// ============================================================
// Orchestrator — Task queue + worker pool
// Features: priority queue, JSON file persistence, webhook
//           callbacks, proper cancellation, graceful shutdown.
// ============================================================

import { v4 as uuid } from "uuid";
import { Task, TaskStatus, AgentEvent } from "../models/types";
import { AgentEngine } from "../agent/engine";
import { createDefaultToolRegistry } from "../tools/registry";
import { createSandbox } from "../sandbox/sandbox";
import { ILLMClient } from "../models/types";
import * as os from "os";
import * as path from "path";
import * as fs from "fs";

export interface OrchestratorConfig {
  llmClient: ILLMClient;
  maxConcurrency?: number;
  sandboxBaseDir?: string;
  model?: string;
  maxIterations?: number;
  maxQueueSize?: number;
  persistedStatePath?: string;   // path for JSON file persistence
  persistenceIntervalMs?: number; // save interval (default: 5000ms)
}

export interface SubmitOptions {
  priority?: number;     // 0-10, higher = more urgent
  webhookUrl?: string;   // callback on completion
}

interface TaskEntry {
  task: Task;
  abortController?: AbortController;
  isProcessing?: boolean;
}

interface PersistedState {
  tasks: Task[];
  lastSaved: string;
}

export class Orchestrator {
  private llmClient: ILLMClient;
  private maxConcurrency: number;
  private sandboxBaseDir: string;
  private model: string;
  private maxIterations: number;
  private maxQueueSize: number;

  private tasks: Map<string, TaskEntry> = new Map();
  private queue: string[] = [];
  private activeCount = 0;
  private shuttingDown = false;

  // Persistence
  private persistedStatePath: string;
  private persistenceIntervalMs: number;
  private persistenceTimer?: ReturnType<typeof setInterval>;
  private dirty = false;

  constructor(config: OrchestratorConfig) {
    this.llmClient = config.llmClient;
    this.maxConcurrency = config.maxConcurrency || Math.max(1, os.cpus().length);
    this.sandboxBaseDir = config.sandboxBaseDir || path.join(os.tmpdir(), "cloud-agent-sandboxes");
    this.model = config.model || null as any; // null = use LLM client's default
    this.maxIterations = config.maxIterations || 30;
    this.maxQueueSize = config.maxQueueSize || 1000;
    this.persistedStatePath = config.persistedStatePath || ""; // empty = no persistence
    this.persistenceIntervalMs = config.persistenceIntervalMs || 5_000;

    fs.mkdirSync(this.sandboxBaseDir, { recursive: true });

    // Attempt to restore persisted state (only if path is set)
    if (this.persistedStatePath) {
      this.restoreState();

      // Start periodic persistence
      this.persistenceTimer = setInterval(() => this.persistState(), this.persistenceIntervalMs);
      if (this.persistenceTimer.unref) this.persistenceTimer.unref();
    }
  }

  // Submit a new task
  submit(prompt: string, options: SubmitOptions = {}): Task {
    if (this.queue.length >= this.maxQueueSize) {
      throw new Error(
        `Task queue is full (${this.maxQueueSize} max). Please try again later.`
      );
    }

    const id = uuid();
    const task: Task = {
      id,
      prompt,
      status: "pending",
      priority: options.priority ?? 0,
      webhookUrl: options.webhookUrl,
      createdAt: new Date().toISOString(),
    };

    this.tasks.set(id, { task });
    // Insert into queue based on priority (higher first, then FIFO within same priority)
    this.enqueueByPriority(id, task.priority);
    this.dirty = true;

    this.processQueue();
    return task;
  }

  // Get task by ID
  getTask(id: string): Task | undefined {
    return this.tasks.get(id)?.task;
  }

  // List all tasks, optionally filtered by status
  listTasks(status?: TaskStatus): Task[] {
    const all = Array.from(this.tasks.values()).map((e) => e.task);
    if (status) return all.filter((t) => t.status === status);
    return all;
  }

  // Cancel a running or pending task
  cancel(id: string): boolean {
    const entry = this.tasks.get(id);
    if (!entry) return false;

    if (entry.task.status === "pending") {
      entry.task.status = "cancelled";
      this.queue = this.queue.filter((qid) => qid !== id);
      this.dirty = true;
      return true;
    }

    if (entry.task.status === "running" && entry.abortController) {
      entry.abortController.abort();
      entry.task.status = "cancelled";
      this.dirty = true;
      return true;
    }

    return false;
  }

  // Get current stats
  getStats(): { queued: number; running: number; total: number } {
    return {
      queued: this.queue.length,
      running: this.activeCount,
      total: this.tasks.size,
    };
  }

  // Graceful shutdown
  async shutdown(timeoutMs: number = 30_000): Promise<void> {
    this.shuttingDown = true;

    // Stop persistence timer
    if (this.persistenceTimer) {
      clearInterval(this.persistenceTimer);
    }

    // Cancel all queued tasks
    for (const taskId of this.queue) {
      const entry = this.tasks.get(taskId);
      if (entry) {
        entry.task.status = "cancelled";
        entry.task.error = "Server shutting down";
      }
    }
    this.queue = [];

    // Wait for active tasks to finish or timeout
    const deadline = Date.now() + timeoutMs;
    while (this.activeCount > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }

    for (const entry of this.tasks.values()) {
      if (entry.task.status === "running" && entry.abortController) {
        entry.abortController.abort();
        entry.task.status = "cancelled";
        entry.task.error = "Server shutting down (forced)";
      }
    }

    // Final persistence save
    this.persistState();
  }

  // Clean up stale completed/failed/cancelled tasks older than maxAge
  purgeOldTasks(maxAgeMs: number = 24 * 60 * 60 * 1000): number {
    const cutoff = new Date(Date.now() - maxAgeMs).toISOString();
    let purged = 0;
    for (const [id, entry] of this.tasks) {
      if (
        (entry.task.status === "completed" ||
          entry.task.status === "failed" ||
          entry.task.status === "cancelled") &&
        entry.task.completedAt &&
        entry.task.completedAt < cutoff
      ) {
        this.tasks.delete(id);
        purged++;
      }
    }
    if (purged > 0) this.dirty = true;
    return purged;
  }

  // ----- Private -----

  private enqueueByPriority(id: string, priority: number): void {
    // Find the right insertion point: after all tasks with >= priority
    let insertIdx = this.queue.length;
    for (let i = 0; i < this.queue.length; i++) {
      const entry = this.tasks.get(this.queue[i]);
      if (entry && (entry.task.priority || 0) < priority) {
        insertIdx = i;
        break;
      }
    }
    this.queue.splice(insertIdx, 0, id);
  }

  private processQueue(): void {
    if (this.shuttingDown) return;

    while (this.activeCount < this.maxConcurrency && this.queue.length > 0) {
      const taskId = this.queue.shift()!;
      const entry = this.tasks.get(taskId);
      if (!entry || entry.task.status === "cancelled") continue;

      this.activeCount++;
      entry.isProcessing = true;
      this.executeTask(taskId).finally(() => {
        if (entry.isProcessing) {
          this.activeCount--;
          entry.isProcessing = false;
        }
        this.processQueue();
      });
    }
  }

  private async executeTask(taskId: string): Promise<void> {
    const entry = this.tasks.get(taskId);
    if (!entry) return;

    const task = entry.task;
    task.status = "running";
    task.startedAt = new Date().toISOString();
    this.dirty = true;

    const abortController = new AbortController();
    entry.abortController = abortController;

    const workDir = path.join(this.sandboxBaseDir, taskId);
    const sandbox = createSandbox({
      workDir,
      type: "local",
      timeoutMs: 120_000,
    });

    const toolRegistry = createDefaultToolRegistry();
    const engine = new AgentEngine({
      llmClient: this.llmClient,
      toolRegistry,
      sandbox,
      model: this.model,
      maxIterations: this.maxIterations,
      signal: abortController.signal,
      onEvent: (event: AgentEvent) => {
        if (event.taskId === taskId) {
          if (event.type === "iteration") {
            task.iterations = event.iteration;
          }
        }
      },
    });

    try {
      const state = await engine.execute(taskId, task.prompt);

      task.status = state.status;
      task.result = state.result;
      task.error = state.error;
      task.completedAt = state.completedAt;
      task.iterations = state.iterations;
      if (state.totalTokens !== undefined) {
        task.tokensUsed = state.totalTokens;
      }
      this.dirty = true;

      // Trigger webhook if configured
      if (task.webhookUrl) {
        this.fireWebhook(task).catch((err) => {
          console.error(`[Orchestrator] Webhook failed for ${taskId}:`, err.message);
        });
      }
    } catch (err: any) {
      task.status = "failed";
      task.error = `Execution error: ${err.message}`;
      task.completedAt = new Date().toISOString();
      this.dirty = true;

      if (task.webhookUrl) {
        this.fireWebhook(task).catch(() => {});
      }
    } finally {
      try {
        await sandbox.cleanup();
      } catch {
        // Best-effort
      }
    }
  }

  private async fireWebhook(task: Task): Promise<void> {
    if (!task.webhookUrl) return;

    const payload = {
      taskId: task.id,
      status: task.status,
      result: task.result,
      error: task.error,
      completedAt: task.completedAt,
      tokensUsed: task.tokensUsed,
      iterations: task.iterations,
    };

    try {
      await fetch(task.webhookUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": "CloudAgentPlatform/1.0 Webhook",
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (err: any) {
      console.error(`[Orchestrator] Webhook delivery failed: ${err.message}`);
    }
  }

  // ----- Persistence -----

  private persistState(): void {
    if (!this.dirty || !this.persistedStatePath) return;

    try {
      const state: PersistedState = {
        tasks: Array.from(this.tasks.values()).map((e) => e.task),
        lastSaved: new Date().toISOString(),
      };
      fs.writeFileSync(this.persistedStatePath, JSON.stringify(state, null, 2), "utf-8");
      this.dirty = false;
    } catch (err: any) {
      console.error(`[Orchestrator] Failed to persist state: ${err.message}`);
    }
  }

  private restoreState(): void {
    try {
      if (!fs.existsSync(this.persistedStatePath)) return;

      const raw = fs.readFileSync(this.persistedStatePath, "utf-8");
      const state: PersistedState = JSON.parse(raw);

      for (const task of state.tasks) {
        // Only restore non-terminal tasks as pending
        if (
          task.status === "completed" ||
          task.status === "failed" ||
          task.status === "cancelled"
        ) {
          // Restore terminal tasks for audit trail
          this.tasks.set(task.id, { task });
        } else {
          // Reset running/pending tasks back to pending
          task.status = "pending";
          task.startedAt = undefined;
          task.iterations = undefined;
          this.tasks.set(task.id, { task });
          this.enqueueByPriority(task.id, task.priority || 0);
        }
      }

      console.log(
        `[Orchestrator] Restored ${state.tasks.length} tasks from persistence (${this.queue.length} re-queued).`
      );
    } catch (err: any) {
      console.error(`[Orchestrator] Failed to restore state: ${err.message}`);
    }
  }
}
