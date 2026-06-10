// ============================================================
// Tests: Agent Engine (ReAct loop)
// Uses MockLLMClient to simulate LLM responses.
// ============================================================

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { AgentEngine } from "../src/agent/engine";
import { MockLLMClient } from "../src/llm/client";
import { ToolRegistry, createDefaultToolRegistry } from "../src/tools/registry";
import { LocalSandbox } from "../src/sandbox/sandbox";
import { LLMResponse, AgentEvent } from "../src/models/types";
import * as path from "path";
import * as os from "os";
import * as fs from "fs";

function makeTempDir() {
  const dir = path.join(os.tmpdir(), `test-agent-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// Helper to create a mock LLM response that calls a tool
function makeToolCallResponse(
  toolName: string,
  args: Record<string, unknown>,
  callId = "call_1"
): LLMResponse {
  return {
    id: "resp-1",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: callId,
              type: "function",
              function: {
                name: toolName,
                arguments: JSON.stringify(args),
              },
            },
          ],
        },
        finish_reason: "tool_calls",
      },
    ],
  };
}

// Helper to create a stop response
function makeStopResponse(content: string): LLMResponse {
  return {
    id: "resp-stop",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content,
        },
        finish_reason: "stop",
      },
    ],
  };
}

describe("AgentEngine", () => {
  let sandbox: LocalSandbox;
  let workDir: string;

  beforeEach(async () => {
    workDir = makeTempDir();
    sandbox = new LocalSandbox({ workDir });
    await sandbox.init();
  });

  afterEach(async () => {
    try { await sandbox.cleanup(); } catch {}
  });

  it("should complete immediately when LLM returns stop", async () => {
    const mockLLM = new MockLLMClient([
      makeStopResponse("I have analyzed the task. Everything looks good!"),
    ]);

    const registry = createDefaultToolRegistry();
    const engine = new AgentEngine({
      llmClient: mockLLM,
      toolRegistry: registry,
      sandbox,
      maxIterations: 5,
    });

    const state = await engine.execute("task-1", "Check if system is healthy");
    expect(state.status).toBe("completed");
    expect(state.result).toContain("analyzed");
    expect(state.iterations).toBe(1);
  });

  it("should execute tool calls from LLM", async () => {
    // LLM sequence: write a file, then complete
    const mockLLM = new MockLLMClient([
      makeToolCallResponse("write_file", {
        path: "report.md",
        content: "# Test Report\nAll tests passed.",
      }),
      makeToolCallResponse("complete", {
        summary: "Created report.md with test results.",
      }),
    ]);

    const registry = createDefaultToolRegistry();
    const engine = new AgentEngine({
      llmClient: mockLLM,
      toolRegistry: registry,
      sandbox,
      maxIterations: 10,
    });

    const state = await engine.execute("task-2", "Create a report");
    expect(state.status).toBe("completed");
    expect(state.result).toContain("report.md");
    expect(state.iterations).toBe(2);

    // Verify the file was actually written
    const content = await sandbox.readFile("report.md");
    expect(content).toContain("# Test Report");
  });

  it("should handle multi-step tool sequences", async () => {
    // Simulate: list files, then grep for TODOs, then complete
    const mockLLM = new MockLLMClient([
      // Step 1: list files
      makeToolCallResponse("list_files", { path: "." }),
      // Step 2: grep for TODO
      makeToolCallResponse("search_content", { pattern: "TODO" }),
      // Step 3: complete
      makeToolCallResponse("complete", {
        summary: "Found 3 TODOs in the codebase.",
      }),
    ]);

    // Pre-populate some files
    await sandbox.writeFile("a.ts", "// TODO: fix this");
    await sandbox.writeFile("b.ts", "// TODO: optimize");

    const registry = createDefaultToolRegistry();
    const engine = new AgentEngine({
      llmClient: mockLLM,
      toolRegistry: registry,
      sandbox,
      maxIterations: 10,
    });

    const state = await engine.execute("task-3", "Find all TODOs");

    expect(state.status).toBe("completed");
    expect(state.iterations).toBe(3);
  });

  it("should fail when max iterations reached", async () => {
    // LLM always calls a tool that doesn't complete
    const mockLLM = new MockLLMClient(
      Array(10)
        .fill(null)
        .map((_, i) =>
          makeToolCallResponse("list_files", { path: "." }, `call_${i}`)
        )
    );

    const registry = createDefaultToolRegistry();
    const engine = new AgentEngine({
      llmClient: mockLLM,
      toolRegistry: registry,
      sandbox,
      maxIterations: 3, // Low limit
    });

    const state = await engine.execute("task-4", "Infinite loop test");
    expect(state.status).toBe("failed");
    expect(state.error).toContain("Max iterations");
  });

  it("should handle events during execution", async () => {
    const mockLLM = new MockLLMClient([
      makeToolCallResponse("execute_command", { command: "echo step1" }),
      makeToolCallResponse("complete", { summary: "Done with events." }),
    ]);

    const events: AgentEvent[] = [];
    const registry = createDefaultToolRegistry();
    const engine = new AgentEngine({
      llmClient: mockLLM,
      toolRegistry: registry,
      sandbox,
      maxIterations: 5,
      onEvent: (e) => events.push(e),
    });

    const state = await engine.execute("task-5", "Test events");

    expect(state.status).toBe("completed");

    // Check we got iteration events
    const iterationEvents = events.filter((e) => e.type === "iteration");
    expect(iterationEvents.length).toBeGreaterThanOrEqual(1);

    // Check we got tool_call events
    const toolCallEvents = events.filter((e) => e.type === "tool_call");
    expect(toolCallEvents.length).toBeGreaterThanOrEqual(1);

    // Check we got completed event
    const completedEvents = events.filter((e) => e.type === "completed");
    expect(completedEvents.length).toBe(1);
  });

  it("should record start and completion timestamps", async () => {
    const mockLLM = new MockLLMClient([
      makeStopResponse("Done."),
    ]);

    const registry = createDefaultToolRegistry();
    const engine = new AgentEngine({
      llmClient: mockLLM,
      toolRegistry: registry,
      sandbox,
      maxIterations: 5,
    });

    const state = await engine.execute("task-ts", "Timestamp test");
    expect(state.startedAt).toBeDefined();
    expect(state.completedAt).toBeDefined();
    expect(new Date(state.completedAt!).getTime()).toBeGreaterThanOrEqual(
      new Date(state.startedAt!).getTime()
    );
  });
});
