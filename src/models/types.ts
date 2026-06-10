// ============================================================
// Cloud Agent Platform — Core Type Definitions
// ============================================================

// ----- Task Lifecycle -----
export type TaskStatus =
  | "pending"      // queued, waiting for a worker
  | "running"      // agent is executing
  | "completed"    // finished successfully
  | "failed"       // finished with an error
  | "cancelled";   // cancelled by user

// ----- LLM Message Types (OpenAI-compatible) -----
export interface LLMMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  name?: string;
  tool_calls?: LLMToolCall[];
  tool_call_id?: string;
}

export interface LLMToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string; // JSON string
  };
}

// ----- Tool Definitions -----
export interface ToolDefinition {
  name: string;
  description: string;
  parameters: ToolParameters;
}

export interface ToolParameters {
  type: "object";
  properties: Record<string, ToolProperty>;
  required: string[];
}

export interface ToolProperty {
  type: string;
  description: string;
  enum?: string[];
  items?: { type: string };
}

// ----- Tool Execution -----
export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface ToolResult {
  tool_call_id: string;
  content: string;
  error?: string;
}

// ----- LLM API Types -----
export interface LLMRequest {
  model: string;
  messages: LLMMessage[];
  tools?: ToolDefinition[];
  tool_choice?: "auto" | "none" | { type: "function"; function: { name: string } };
  temperature?: number;
  max_tokens?: number;
  stream?: false;
}

export interface LLMResponse {
  id: string;
  choices: LLMChoice[];
  usage?: LLMUsage;
  /** Total tokens accumulated across retries for this request */
  _accumulatedTokens?: number;
}

export interface LLMChoice {
  index: number;
  message: LLMMessage;
  finish_reason: "stop" | "tool_calls" | "length";
}

export interface LLMUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

// ----- Agent -----
export interface AgentState {
  taskId: string;
  status: TaskStatus;
  messages: LLMMessage[];
  iterations: number;
  maxIterations: number;
  startedAt?: string;
  completedAt?: string;
  result?: string;
  error?: string;
  totalTokens?: number;    // accumulated token usage across all LLM calls
}

// ----- Task (public API model) -----
export interface Task {
  id: string;
  prompt: string;
  status: TaskStatus;
  priority: number;         // 0-10, higher = more urgent (default: 0)
  webhookUrl?: string;      // optional URL for completion notification
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
  result?: string;
  error?: string;
  iterations?: number;
  tokensUsed?: number;      // total tokens used by LLM (prompt + completion)
}

// ----- Sandbox Interface -----
export interface SandboxConfig {
  workDir: string;
  env?: Record<string, string>;
  timeoutMs?: number;
}

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
}

export interface ISandbox {
  init(): Promise<void>;
  executeCommand(command: string, options?: { cwd?: string; timeoutMs?: number }): Promise<CommandResult>;
  readFile(path: string): Promise<string>;
  writeFile(path: string, content: string): Promise<void>;
  listFiles(dirPath?: string): Promise<string[]>;
  grep(pattern: string, path?: string): Promise<string>;
  cleanup(): Promise<void>;
}

// ----- Tool Handler -----
export interface IToolHandler {
  definition: ToolDefinition;
  execute(call: ToolCall, sandbox: ISandbox): Promise<ToolResult>;
}

// ----- LLM Client Interface -----
export interface ILLMClient {
  chat(request: LLMRequest): Promise<LLMResponse>;
}

// ----- Event Emitter for agent lifecycle -----
export type AgentEvent =
  | { type: "iteration"; taskId: string; iteration: number }
  | { type: "tool_call"; taskId: string; toolName: string }
  | { type: "tool_result"; taskId: string; toolName: string }
  | { type: "completed"; taskId: string; result: string }
  | { type: "failed"; taskId: string; error: string }
  | { type: "cancelled"; taskId: string };

export type AgentEventHandler = (event: AgentEvent) => void;
