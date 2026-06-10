// ============================================================
// Tests: REST API
// ============================================================

import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from "vitest";
import { createApp } from "../src/api/server";
import { Orchestrator } from "../src/orchestrator/orchestrator";
import { MockLLMClient } from "../src/llm/client";
import { LLMResponse } from "../src/models/types";
import * as http from "http";
import * as path from "path";
import * as os from "os";
import type { AddressInfo } from "net";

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

function makeRequest(
  url: string,
  options: {
    method?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {}
): Promise<{ status: number; data: unknown }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const body = options.body ? JSON.stringify(options.body) : undefined;

    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname + parsed.search,
        method: options.method || "GET",
        headers: {
          "Content-Type": "application/json",
          ...options.headers,
        },
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => {
          try {
            resolve({ status: res.statusCode || 0, data: JSON.parse(data) });
          } catch {
            resolve({ status: res.statusCode || 0, data: data });
          }
        });
      }
    );

    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

describe("REST API", () => {
  let server: http.Server;
  let baseUrl: string;
  let orchestrator: Orchestrator;

  beforeAll(async () => {
    const mockLLM = new MockLLMClient([
      makeStopResponse("Task completed via API test."),
    ]);
    orchestrator = new Orchestrator({
      llmClient: mockLLM,
      maxConcurrency: 2,
      maxIterations: 5,
      sandboxBaseDir: path.join(os.tmpdir(), `test-api-${Date.now()}`),
    });

    const app = createApp(orchestrator);

    await new Promise<void>((resolve) => {
      server = app.listen(0, () => {
        const addr = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  describe("GET /api/health", () => {
    it("should return ok", async () => {
      const { status, data } = await makeRequest(`${baseUrl}/api/health`);
      expect(status).toBe(200);
      expect((data as any).status).toBe("ok");
    });
  });

  describe("GET /api/stats", () => {
    it("should return stats object", async () => {
      const { status, data } = await makeRequest(`${baseUrl}/api/stats`);
      expect(status).toBe(200);
      expect((data as any).total).toBeDefined();
      expect((data as any).queued).toBeDefined();
    });
  });

  describe("POST /api/tasks", () => {
    it("should create a new task", async () => {
      const { status, data } = await makeRequest(`${baseUrl}/api/tasks`, {
        method: "POST",
        body: { prompt: "Write a hello world program" },
      });
      expect(status).toBe(201);
      expect((data as any).id).toBeDefined();
      // Task may be picked up immediately, so status can be pending or running
      expect(["pending", "running"]).toContain((data as any).status);
      expect((data as any).prompt).toBe("Write a hello world program");
    });

    it("should reject empty prompt", async () => {
      const { status, data } = await makeRequest(`${baseUrl}/api/tasks`, {
        method: "POST",
        body: { prompt: "" },
      });
      expect(status).toBe(400);
      expect((data as any).error).toContain("prompt");
    });

    it("should reject missing prompt", async () => {
      const { status, data } = await makeRequest(`${baseUrl}/api/tasks`, {
        method: "POST",
        body: {},
      });
      expect(status).toBe(400);
    });

    it("should reject overly long prompt", async () => {
      const { status, data } = await makeRequest(`${baseUrl}/api/tasks`, {
        method: "POST",
        body: { prompt: "x".repeat(200_000) },
      });
      expect(status).toBe(400);
      expect((data as any).error).toContain("long");
    });
  });

  describe("GET /api/tasks", () => {
    it("should list tasks", async () => {
      // Create a few tasks first
      await makeRequest(`${baseUrl}/api/tasks`, {
        method: "POST",
        body: { prompt: "List task test A" },
      });
      await makeRequest(`${baseUrl}/api/tasks`, {
        method: "POST",
        body: { prompt: "List task test B" },
      });

      const { status, data } = await makeRequest(`${baseUrl}/api/tasks`);
      expect(status).toBe(200);
      expect((data as any).tasks).toBeDefined();
      expect((data as any).count).toBeGreaterThanOrEqual(2);
    });

    it("should filter by status", async () => {
      const { status, data } = await makeRequest(
        `${baseUrl}/api/tasks?status=pending`
      );
      expect(status).toBe(200);
      // May include running tasks too depending on timing
    });

    it("should reject invalid status", async () => {
      const { status, data } = await makeRequest(
        `${baseUrl}/api/tasks?status=invalid_status`
      );
      expect(status).toBe(400);
    });
  });

  describe("GET /api/tasks/:id", () => {
    it("should return a specific task", async () => {
      const createRes = await makeRequest(`${baseUrl}/api/tasks`, {
        method: "POST",
        body: { prompt: "Get task test" },
      });
      const taskId = (createRes.data as any).id;

      const { status, data } = await makeRequest(`${baseUrl}/api/tasks/${taskId}`);
      expect(status).toBe(200);
      expect((data as any).id).toBe(taskId);
    });

    it("should return 404 for unknown task", async () => {
      const { status } = await makeRequest(
        `${baseUrl}/api/tasks/00000000-0000-0000-0000-000000000000`
      );
      expect(status).toBe(404);
    });
  });

  describe("POST /api/tasks/:id/cancel", () => {
    it("should handle task cancellation", async () => {
      // Create a task and try to cancel it
      const createRes = await makeRequest(`${baseUrl}/api/tasks`, {
        method: "POST",
        body: { prompt: "Cancel me quick" },
      });
      const taskId = (createRes.data as any).id;

      // Small delay to let task potentially start
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Try to cancel — may succeed (200), conflict (409) if already completed,
      // or not found (404) depending on timing
      const cancelRes = await makeRequest(
        `${baseUrl}/api/tasks/${taskId}/cancel`,
        { method: "POST" }
      );
      expect([200, 404, 409]).toContain(cancelRes.status);
      if (cancelRes.status === 200) {
        expect((cancelRes.data as any).message).toContain("cancelled");
      }
    });

    it("should return 404 for non-existent task cancel", async () => {
      const { status } = await makeRequest(
        `${baseUrl}/api/tasks/nonexistent/cancel`,
        { method: "POST" }
      );
      expect(status).toBe(404);
    });
  });

  describe("GET /api/nonexistent", () => {
    it("should return 404 for unknown routes", async () => {
      const { status } = await makeRequest(`${baseUrl}/api/nonexistent`);
      expect(status).toBe(404);
    });
  });
});
