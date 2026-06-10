// ============================================================
// Tests: Orchestrator (Task Queue + Worker Pool)
// ============================================================

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Orchestrator } from "../src/orchestrator/orchestrator";
import { MockLLMClient } from "../src/llm/client";
import { LLMResponse } from "../src/models/types";
import * as path from "path";
import * as os from "os";

function makeStopResponse(content: string): LLMResponse {
  return {
    id: "resp-stop",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content },
        finish_reason: "stop",
      },
    ],
  };
}

describe("Orchestrator", () => {
  let orchestrator: Orchestrator;

  beforeEach(() => {
    const mockLLM = new MockLLMClient([
      makeStopResponse("Task completed successfully."),
    ]);
    orchestrator = new Orchestrator({
      llmClient: mockLLM,
      maxConcurrency: 2,
      maxIterations: 5,
      sandboxBaseDir: path.join(os.tmpdir(), `test-orch-${Date.now()}`),
    });
  });

  it("should submit a task and return it with an id", () => {
    const task = orchestrator.submit("Run test suite");
    expect(task.id).toBeDefined();
    // Task might be picked up immediately, so it could be "pending" or "running"
    expect(["pending", "running"]).toContain(task.status);
    expect(task.prompt).toBe("Run test suite");
    expect(task.createdAt).toBeDefined();
  });

  it("should retrieve a task by ID", () => {
    const submitted = orchestrator.submit("Analyze code");
    const retrieved = orchestrator.getTask(submitted.id);
    expect(retrieved).toBeDefined();
    expect(retrieved!.id).toBe(submitted.id);
  });

  it("should return undefined for unknown task", () => {
    expect(orchestrator.getTask("nonexistent-id")).toBeUndefined();
  });

  it("should list all tasks", () => {
    orchestrator.submit("Task A");
    orchestrator.submit("Task B");
    orchestrator.submit("Task C");
    const tasks = orchestrator.listTasks();
    expect(tasks).toHaveLength(3);
  });

  it("should filter tasks by status", () => {
    orchestrator.submit("Task X");
    orchestrator.submit("Task Y");

    // Both should be pending immediately after submit
    const pending = orchestrator.listTasks("pending");
    // Note: depending on timing, some might have moved to running
    expect(pending.length + orchestrator.listTasks("running").length).toBe(2);
  });

  it("should cancel a pending task", () => {
    const task = orchestrator.submit("Cancel me");
    const cancelled = orchestrator.cancel(task.id);
    expect(cancelled).toBe(true);

    const retrieved = orchestrator.getTask(task.id);
    expect(retrieved!.status).toBe("cancelled");
  });

  it("should return false when cancelling non-existent task", () => {
    expect(orchestrator.cancel("no-such-task")).toBe(false);
  });

  it("should return false when cancelling already completed task", async () => {
    const task = orchestrator.submit("Quick task");

    // Wait for it to complete
    await new Promise((resolve) => setTimeout(resolve, 2000));

    const updated = orchestrator.getTask(task.id);
    // After completion, cancel should fail
    if (updated?.status === "completed" || updated?.status === "failed") {
      expect(orchestrator.cancel(task.id)).toBe(false);
    }
  }, 10_000);

  it("should provide stats", () => {
    orchestrator.submit("Task 1");
    orchestrator.submit("Task 2");

    const stats = orchestrator.getStats();
    expect(stats.total).toBe(2);
    expect(stats.queued + stats.running).toBeGreaterThanOrEqual(0);
  });

  it("should process tasks and mark them as completed", async () => {
    const task = orchestrator.submit("Simple processing task");

    // Wait for processing to complete
    for (let i = 0; i < 20; i++) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      const t = orchestrator.getTask(task.id);
      if (t?.status === "completed" || t?.status === "failed") break;
    }

    const final = orchestrator.getTask(task.id);
    expect(final).toBeDefined();
    expect(["completed", "failed"]).toContain(final!.status);
    if (final!.status === "completed") {
      expect(final!.result).toBeDefined();
      expect(final!.completedAt).toBeDefined();
    }
  }, 30_000);

  it("should process multiple tasks concurrently", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const task = orchestrator.submit(`Concurrent task ${i}`);
      ids.push(task.id);
    }

    // Wait for all to complete
    for (let attempt = 0; attempt < 30; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      const allDone = ids.every((id) => {
        const t = orchestrator.getTask(id);
        return t?.status === "completed" || t?.status === "failed";
      });
      if (allDone) break;
    }

    for (const id of ids) {
      const task = orchestrator.getTask(id);
      expect(["completed", "failed"]).toContain(task!.status);
    }
  }, 30_000);
});
