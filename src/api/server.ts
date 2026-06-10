// ============================================================
// REST API — Express server with JSON endpoints
// Features: rate limiting with auto-cleanup, API key auth,
//           configurable CORS, security headers, SSE streaming,
//           webhook callbacks, JSON parse error handling,
//           Prometheus-compatible metrics endpoint.
// ============================================================

import express, { Request, Response, NextFunction } from "express";
import { Orchestrator } from "../orchestrator/orchestrator";
import { TaskStatus } from "../models/types";
import { EventEmitter } from "events";

export interface ApiConfig {
  allowOrigin?: string;
  requireApiKey?: boolean;
  apiKey?: string;
  rateLimitWindowMs?: number;
  maxRequestsPerWindow?: number;
}

interface RateLimitEntry {
  count: number;
  resetAt: number;
}

// ----- Event bus for SSE streaming -----
export const taskEventBus = new EventEmitter();
taskEventBus.setMaxListeners(200);

export { taskEventBus as events };

export function createApp(
  orchestrator: Orchestrator,
  config: ApiConfig = {}
): express.Application {
  const app = express();

  const allowOrigin = config.allowOrigin || "*";
  const requireApiKey = config.requireApiKey ?? false;
  const apiKey = config.apiKey || "";
  const rateLimitWindowMs = config.rateLimitWindowMs || 60_000;
  const maxRequestsPerWindow = config.maxRequestsPerWindow || 100;

  // ----- Middleware -----

  // JSON body parser with error handling (M5 + L9)
  app.use((req: Request, res: Response, next: NextFunction) => {
    express.json({ limit: "1mb" })(req, res, (err) => {
      if (err) {
        if (err.type === "entity.too.large") {
          res.status(413).json({ error: "Request body too large. Maximum is 1 MB." });
          return;
        }
        // Catch JSON parse errors
        if (err instanceof SyntaxError || err.status === 400) {
          res.status(400).json({
            error: "Invalid JSON in request body. Please check your syntax.",
          });
          return;
        }
        next(err);
        return;
      }
      next();
    });
  });

  // Security headers (L8 - helmet-like)
  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("X-XSS-Protection", "1; mode=block");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'"
    );
    res.setHeader(
      "Strict-Transport-Security",
      "max-age=31536000; includeSubDomains"
    );
    next();
  });

  // Request logging
  app.use((req: Request, _res: Response, next: NextFunction) => {
    const start = Date.now();
    _res.on("finish", () => {
      const duration = Date.now() - start;
      if (req.path !== "/api/health" && req.path !== "/api/metrics") {
        console.log(
          `${req.method} ${req.path} ${_res.statusCode} ${duration}ms`
        );
      }
    });
    next();
  });

  // CORS
  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader("Access-Control-Allow-Origin", allowOrigin);
    res.setHeader(
      "Access-Control-Allow-Methods",
      "GET, POST, OPTIONS"
    );
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type, Authorization, X-API-Key"
    );
    if (_req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }
    next();
  });

  // API Key Authentication (optional)
  if (requireApiKey) {
    app.use((req: Request, res: Response, next: NextFunction) => {
      if (req.path === "/api/health" || req.path === "/api/metrics") {
        next();
        return;
      }
      const providedKey =
        req.headers["x-api-key"] as string ||
        (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
      if (!providedKey || providedKey !== apiKey) {
        res.status(401).json({ error: "Unauthorized — valid API key required" });
        return;
      }
      next();
    });
  }

  // Rate Limiting with periodic cleanup (M1 fix)
  const rateLimitMap = new Map<string, RateLimitEntry>();

  // Periodic cleanup: remove expired entries every 5 minutes
  const cleanupInterval = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of rateLimitMap) {
      if (now > entry.resetAt) {
        rateLimitMap.delete(key);
      }
    }
  }, 5 * 60 * 1000);
  // Allow the timer to not keep the process alive
  if (cleanupInterval.unref) cleanupInterval.unref();

  app.use((req: Request, res: Response, next: NextFunction) => {
    const ip = req.ip || req.socket.remoteAddress || "unknown";
    const now = Date.now();
    const entry = rateLimitMap.get(ip);

    if (!entry || now > entry.resetAt) {
      rateLimitMap.set(ip, { count: 1, resetAt: now + rateLimitWindowMs });
      next();
      return;
    }

    entry.count++;
    if (entry.count > maxRequestsPerWindow) {
      const retryAfter = Math.ceil((entry.resetAt - now) / 1000);
      res.setHeader("Retry-After", String(retryAfter));
      res.status(429).json({
        error: `Rate limit exceeded. Try again in ${retryAfter} seconds.`,
      });
      return;
    }

    next();
  });

  // ----- Routes -----

  // Health
  app.get("/api/health", (_req: Request, res: Response) => {
    res.json({
      status: "ok",
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
    });
  });

  // Metrics (Prometheus-compatible)
  app.get("/api/metrics", (_req: Request, res: Response) => {
    const stats = orchestrator.getStats();
    const metrics = [
      "# HELP cloud_agent_tasks_total Total tasks tracked",
      "# TYPE cloud_agent_tasks_total gauge",
      `cloud_agent_tasks_total ${stats.total}`,
      "",
      "# HELP cloud_agent_tasks_queued Tasks waiting in queue",
      "# TYPE cloud_agent_tasks_queued gauge",
      `cloud_agent_tasks_queued ${stats.queued}`,
      "",
      "# HELP cloud_agent_tasks_running Tasks currently executing",
      "# TYPE cloud_agent_tasks_running gauge",
      `cloud_agent_tasks_running ${stats.running}`,
      "",
      "# HELP cloud_agent_tasks_completed Tasks completed successfully",
      "# TYPE cloud_agent_tasks_completed gauge",
      `cloud_agent_tasks_completed ${orchestrator.listTasks("completed").length}`,
      "",
      "# HELP cloud_agent_tasks_failed Tasks that failed",
      "# TYPE cloud_agent_tasks_failed gauge",
      `cloud_agent_tasks_failed ${orchestrator.listTasks("failed").length}`,
      "",
      "# HELP cloud_agent_uptime_seconds Process uptime in seconds",
      "# TYPE cloud_agent_uptime_seconds gauge",
      `cloud_agent_uptime_seconds ${process.uptime()}`,
      "",
    ].join("\n");
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.send(metrics);
  });

  // Stats
  app.get("/api/stats", (_req: Request, res: Response) => {
    const stats = orchestrator.getStats();
    const completed = orchestrator.listTasks("completed").length;
    const failed = orchestrator.listTasks("failed").length;
    res.json({
      ...stats,
      completed,
      failed,
      uptime: process.uptime(),
    });
  });

  // Submit Task (now supports priority, webhookUrl)
  app.post("/api/tasks", (req: Request, res: Response) => {
    const { prompt, priority, webhookUrl } = req.body;

    if (!prompt || typeof prompt !== "string" || prompt.trim().length === 0) {
      res.status(400).json({
        error: "Missing or invalid 'prompt' field. Provide a natural language task description.",
      });
      return;
    }

    if (prompt.length > 100_000) {
      res.status(400).json({
        error: "Prompt too long. Maximum is 100,000 characters.",
      });
      return;
    }

    // Validate priority
    if (priority !== undefined) {
      if (typeof priority !== "number" || priority < 0 || priority > 10) {
        res.status(400).json({
          error: "Priority must be a number between 0 (lowest) and 10 (highest).",
        });
        return;
      }
    }

    // Validate webhook URL
    if (webhookUrl !== undefined) {
      if (
        typeof webhookUrl !== "string" ||
        (!webhookUrl.startsWith("http://") && !webhookUrl.startsWith("https://"))
      ) {
        res.status(400).json({
          error: "webhookUrl must be a valid HTTP or HTTPS URL.",
        });
        return;
      }
    }

    try {
      const task = orchestrator.submit(prompt.trim(), {
        priority: priority ?? 0,
        webhookUrl,
      });
      res.status(201).json(task);
    } catch (err: any) {
      res.status(503).json({ error: err.message });
    }
  });

  // List Tasks
  app.get("/api/tasks", (req: Request, res: Response) => {
    const statusParam = req.query.status as string | undefined;

    if (statusParam) {
      const validStatuses: TaskStatus[] = [
        "pending", "running", "completed", "failed", "cancelled",
      ];
      if (!validStatuses.includes(statusParam as TaskStatus)) {
        res.status(400).json({
          error: `Invalid status "${statusParam}". Must be one of: ${validStatuses.join(", ")}`,
        });
        return;
      }
    }

    const tasks = orchestrator.listTasks(statusParam as TaskStatus | undefined);
    res.json({ tasks, count: tasks.length });
  });

  // Get Task
  app.get("/api/tasks/:id", (req: Request, res: Response) => {
    const task = orchestrator.getTask(req.params.id as string);
    if (!task) {
      res.status(404).json({ error: "Task not found" });
      return;
    }
    res.json(task);
  });

  // Cancel Task
  app.post("/api/tasks/:id/cancel", (req: Request, res: Response) => {
    const task = orchestrator.getTask(req.params.id as string);
    if (!task) {
      res.status(404).json({ error: "Task not found" });
      return;
    }

    if (
      task.status === "completed" ||
      task.status === "failed" ||
      task.status === "cancelled"
    ) {
      res.status(409).json({
        error: `Task cannot be cancelled — current status is "${task.status}".`,
        taskId: req.params.id,
      });
      return;
    }

    const cancelled = orchestrator.cancel(req.params.id as string);
    if (cancelled) {
      res.json({ message: "Task cancelled", taskId: req.params.id });
    } else {
      res.status(409).json({
        error: "Task could not be cancelled.",
        taskId: req.params.id,
      });
    }
  });

  // SSE streaming endpoint for task progress
  app.get("/api/tasks/:id/stream", (req: Request, res: Response) => {
    const taskId = req.params.id as string;
    const task = orchestrator.getTask(taskId);

    if (!task) {
      res.status(404).json({ error: "Task not found" });
      return;
    }

    // Set SSE headers
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no"); // nginx buffering off

    // Send current state immediately
    res.write(`data: ${JSON.stringify({ type: "status", task })}\n\n`);

    // If already done, close
    if (
      task.status === "completed" ||
      task.status === "failed" ||
      task.status === "cancelled"
    ) {
      res.write(`data: ${JSON.stringify({ type: "done", task })}\n\n`);
      res.end();
      return;
    }

    // Poll for changes (simple polling-based SSE)
    const pollInterval = setInterval(() => {
      const current = orchestrator.getTask(taskId);
      if (!current) {
        res.write(
          `data: ${JSON.stringify({ type: "error", message: "Task not found" })}\n\n`
        );
        clearInterval(pollInterval);
        res.end();
        return;
      }

      res.write(`data: ${JSON.stringify({ type: "status", task: current })}\n\n`);

      if (
        current.status === "completed" ||
        current.status === "failed" ||
        current.status === "cancelled"
      ) {
        res.write(`data: ${JSON.stringify({ type: "done", task: current })}\n\n`);
        clearInterval(pollInterval);
        res.end();
      }
    }, 1000);

    // Clean up on client disconnect
    req.on("close", () => {
      clearInterval(pollInterval);
    });
  });

  // ----- Error Handling -----

  // 404
  app.use((_req: Request, res: Response) => {
    res.status(404).json({ error: "Not found" });
  });

  // 500
  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    console.error("[API] Unhandled error:", err.message);
    res.status(500).json({ error: "Internal server error" });
  });

  return app;
}
