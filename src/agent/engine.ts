// ============================================================
// Agent Engine — Core ReAct (Reasoning + Acting) loop
// Features: AbortSignal support, robust error recovery,
//           context window management, proper tool call parsing.
// ============================================================

import { ILLMClient } from "../models/types";
import {
  AgentState,
  AgentEvent,
  AgentEventHandler,
  LLMMessage,
  LLMRequest,
  LLMToolCall,
  ToolCall,
} from "../models/types";
import { ToolRegistry } from "../tools/registry";
import { ISandbox } from "../models/types";

export interface AgentConfig {
  llmClient: ILLMClient;
  toolRegistry: ToolRegistry;
  sandbox: ISandbox;
  model?: string;
  maxIterations?: number;
  systemPrompt?: string;
  onEvent?: AgentEventHandler;
  // Context window management
  maxContextMessages?: number; // max messages to keep (default: 50)
  signal?: AbortSignal;        // cancellation signal
}

const DEFAULT_SYSTEM_PROMPT = `You are an autonomous AI agent running in a cloud sandbox environment.
Your job is to complete the user's task by reasoning, using tools, and iterating until done.

## Available Tools
You have access to the following tools:
- **execute_command**: Run shell commands (git, npm, python, ls, cat, grep, etc.)
- **read_file**: Read the contents of a file
- **write_file**: Write content to a file
- **list_files**: List files in a directory
- **search_content**: Search for patterns in files (like grep)
- **web_fetch**: Fetch content from a URL
- **complete**: Signal task completion with a summary

## Rules
1. Think step by step. Break complex tasks into smaller steps.
2. Use tools to interact with the environment. Do NOT simulate tool results.
3. After each tool result, analyze what happened and decide the next step.
4. If a command fails, try to understand why and fix it.
5. When the task is done, call the **complete** tool with a summary.
6. Be thorough but efficient — don't over-engineer simple tasks.
7. If you encounter an error you can't fix after 3 attempts, report it and call complete.

## Output Format
You communicate via tool calls. When you have nothing more to do, call the complete tool.`;

export class AgentEngine {
  private llmClient: ILLMClient;
  private toolRegistry: ToolRegistry;
  private sandbox: ISandbox;
  private model: string;
  private maxIterations: number;
  private systemPrompt: string;
  private onEvent?: AgentEventHandler;
  private maxContextMessages: number;

  constructor(config: AgentConfig) {
    this.llmClient = config.llmClient;
    this.toolRegistry = config.toolRegistry;
    this.sandbox = config.sandbox;
    this.model = config.model || null as any; // null = use LLM client's default
    this.maxIterations = config.maxIterations || 30;
    this.systemPrompt = config.systemPrompt || DEFAULT_SYSTEM_PROMPT;
    this.onEvent = config.onEvent;
    this.maxContextMessages = config.maxContextMessages || 60;
    // Store signal if provided
    this._signal = config.signal;
  }

  private _signal?: AbortSignal;

  async execute(taskId: string, userPrompt: string): Promise<AgentState> {
    const state: AgentState = {
      taskId,
      status: "running",
      messages: [
        { role: "system", content: this.systemPrompt },
        { role: "user", content: userPrompt },
      ],
      iterations: 0,
      maxIterations: this.maxIterations,
      startedAt: new Date().toISOString(),
      totalTokens: 0,
    };

    try {
      // Initialize sandbox
      await this.sandbox.init();

      // Check cancellation before starting
      if (this._signal?.aborted) {
        state.status = "cancelled";
        state.completedAt = new Date().toISOString();
        this.emit({ type: "cancelled", taskId });
        return state;
      }

      // Main agent loop
      while (state.iterations < this.maxIterations) {
        // Check cancellation each iteration
        if (this._signal?.aborted) {
          state.status = "cancelled";
          state.error = "Task was cancelled by user.";
          state.completedAt = new Date().toISOString();
          this.emit({ type: "cancelled", taskId });
          return state;
        }

        state.iterations++;
        this.emit({ type: "iteration", taskId, iteration: state.iterations });

        // Trim context window if needed
        this.trimContext(state);

        // Call LLM — prefer client's model; only override if explicitly configured
        const request: LLMRequest = {
          model: (this.model && this.model !== "gpt-4o") ? this.model : undefined as any,
          messages: state.messages,
          tools: this.toolRegistry.getDefinitions(),
          tool_choice: "auto",
        };

        let response;
        try {
          response = await this.llmClient.chat(request);
        } catch (err: any) {
          // Retry on the next iteration if still within limits
          // Don't inject fake assistant messages — just retry the request
          if (state.iterations < this.maxIterations) {
            // Push a system-style note about the failure (not as assistant)
            state.messages.push({
              role: "user",
              content: `[System note: The previous LLM call failed: ${err.message}. Please try again.]`,
            });
            continue;
          }
          throw err;
        }

        const choice = response.choices?.[0];
        if (!choice) {
          throw new Error("LLM returned empty choices");
        }

        // Track token usage
        if (response.usage) {
          state.totalTokens = (state.totalTokens || 0) + response.usage.total_tokens;
        }
        if (response._accumulatedTokens) {
          state.totalTokens = (state.totalTokens || 0) + response._accumulatedTokens;
        }

        const message = choice.message;
        state.messages.push(message);

        // Check if LLM wants to call tools
        if (choice.finish_reason === "tool_calls" && message.tool_calls) {
          for (const tc of message.tool_calls) {
            // Check cancellation before each tool execution
            if (this._signal?.aborted) {
              state.status = "cancelled";
              state.error = "Task was cancelled by user.";
              state.completedAt = new Date().toISOString();
              this.emit({ type: "cancelled", taskId });
              return state;
            }

            const toolCall = this.parseToolCall(tc);
            if (!toolCall) {
              // Report parse failure to LLM so it can retry
              state.messages.push({
                role: "tool",
                tool_call_id: tc.id,
                content: `Error: Failed to parse tool call arguments for "${tc.function.name}". Arguments must be valid JSON. Please retry with correct JSON.`,
              });
              this.emit({ type: "tool_result", taskId, toolName: tc.function.name });
              continue;
            }

            this.emit({ type: "tool_call", taskId, toolName: toolCall.name });

            // Check for completion signal
            if (toolCall.name === "complete") {
              const summary = (toolCall.arguments.summary as string) || "Task completed.";
              state.status = "completed";
              state.result = summary;
              state.completedAt = new Date().toISOString();
              state.messages.push({
                role: "tool",
                tool_call_id: tc.id,
                content: `Task completed. ${summary}`,
              });
              this.emit({ type: "completed", taskId, result: summary });
              return state;
            }

            // Execute the tool
            const result = await this.toolRegistry.execute(toolCall, this.sandbox);
            this.emit({ type: "tool_result", taskId, toolName: toolCall.name });

            // Add tool result to conversation
            state.messages.push({
              role: "tool",
              tool_call_id: tc.id,
              content: result.error
                ? `Error: ${result.error}`
                : result.content || "(tool executed successfully)",
            });
          }
        } else if (choice.finish_reason === "stop") {
          // LLM finished — check if it actually completed the task
          const content = message.content || "";
          if (
            content.toLowerCase().includes("i'm not sure") ||
            content.toLowerCase().includes("i cannot") ||
            content.toLowerCase().includes("i don't know")
          ) {
            // LLM expressed uncertainty — give it another chance
            state.messages.push({
              role: "user",
              content:
                "If you're unsure, please try using available tools to gather information. " +
                "If the task truly cannot be completed, call the complete tool with an explanation.",
            });
            continue;
          }

          state.status = "completed";
          state.result = content || "Task completed.";
          state.completedAt = new Date().toISOString();
          this.emit({ type: "completed", taskId, result: state.result });
          return state;
        } else if (choice.finish_reason === "length") {
          // Response truncated — ask LLM to continue
          state.messages.push({
            role: "user",
            content:
              "Your response was cut off. Please continue from where you left off.",
          });
          // Continue loop
        }
        // Unknown finish_reason — continue loop
      }

      // Max iterations reached
      state.status = "failed";
      state.error = `Max iterations (${this.maxIterations}) reached without completion.`;
      state.completedAt = new Date().toISOString();
      this.emit({ type: "failed", taskId, error: state.error });
      return state;
    } catch (err: any) {
      state.status = "failed";
      state.error = `Agent error: ${err.message}`;
      state.completedAt = new Date().toISOString();
      this.emit({ type: "failed", taskId, error: state.error });
      return state;
    }
  }

  // ----- Context Window Management -----
  // Keep system prompt + user prompt + most recent N messages
  private trimContext(state: AgentState): void {
    if (state.messages.length <= this.maxContextMessages) return;

    // Always keep system message (index 0) and user prompt (index 1)
    const systemMsg = state.messages[0];
    const userPrompt = state.messages[1];

    // Keep the most recent messages, minus room for system + user
    const keepCount = this.maxContextMessages - 2;
    const recentMessages = state.messages.slice(-keepCount);

    // Reconstruct messages array
    state.messages = [systemMsg, userPrompt, ...recentMessages];
  }

  // ----- Tool Call Parsing -----
  private parseToolCall(tc: LLMToolCall): ToolCall | null {
    try {
      let args: Record<string, unknown>;
      if (typeof tc.function.arguments === "string") {
        // Handle malformed JSON that LLMs sometimes produce
        const cleaned = tc.function.arguments.trim();
        args = JSON.parse(cleaned);
      } else {
        args = tc.function.arguments as unknown as Record<string, unknown>;
      }
      return {
        id: tc.id,
        name: tc.function.name,
        arguments: args,
      };
    } catch {
      // Log the parse failure for debugging
      console.error(
        `[AgentEngine] Failed to parse tool call args for "${tc.function.name}":`,
        tc.function.arguments?.slice(0, 200)
      );
      return null;
    }
  }

  // ----- Event Emission -----
  private emit(event: AgentEvent): void {
    try {
      this.onEvent?.(event);
    } catch (err) {
      // Log handler errors but don't let them break the agent
      console.error("[AgentEngine] Event handler error:", err);
    }
  }
}
