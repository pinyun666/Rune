// ============================================================
// Cloud Agent Platform — Main Entry Point
// Features: graceful shutdown, proper error handling,
//           configurable auth & CORS.
// ============================================================

import { createApp, ApiConfig } from "./api/server";
import { Orchestrator } from "./orchestrator/orchestrator";
import { LLMClient } from "./llm/client";

async function main() {
  // ----- Configuration (from environment variables) -----
  const PORT = parseInt(process.env.PORT || "3000", 10);
  const LLM_API_KEY = process.env.LLM_API_KEY || process.env.OPENAI_API_KEY || "";
  const LLM_BASE_URL = process.env.LLM_BASE_URL || process.env.OPENAI_BASE_URL;
  const LLM_MODEL = process.env.LLM_MODEL || "gpt-4o";
  const MAX_CONCURRENCY = parseInt(process.env.MAX_CONCURRENCY || "4", 10);
  const MAX_ITERATIONS = parseInt(process.env.MAX_ITERATIONS || "30", 10);
  const MAX_QUEUE_SIZE = parseInt(process.env.MAX_QUEUE_SIZE || "1000", 10);
  const PERSISTED_STATE_PATH = process.env.PERSISTED_STATE_PATH || undefined;
  const SANDBOX_BASE_DIR = process.env.SANDBOX_BASE_DIR || undefined;
  const PURGE_OLD_TASKS_HOURS = parseInt(process.env.PURGE_OLD_TASKS_HOURS || "0", 10);

  // API auth config
  const API_KEY = process.env.API_KEY || "";
  const CORS_ORIGIN = process.env.CORS_ORIGIN || "*";
  const REQUIRE_API_KEY =
    process.env.REQUIRE_API_KEY === "true" || !!API_KEY;

  // ----- Validate config -----
  if (!LLM_API_KEY) {
    console.error(
      "ERROR: No LLM_API_KEY or OPENAI_API_KEY environment variable set.\n" +
        "The platform cannot function without a valid API key.\n" +
        "Set it via: export OPENAI_API_KEY=sk-...\n"
    );
    process.exit(1);
  }

  // ----- Create LLM client -----
  const llmClient = new LLMClient({
    apiKey: LLM_API_KEY,
    baseUrl: LLM_BASE_URL,
    model: LLM_MODEL,
    temperature: 0.2,
    maxTokens: 4096,
    maxRetries: 3,
    requestTimeoutMs: 120_000,
  });

  // ----- Create orchestrator -----
  const orchestrator = new Orchestrator({
    llmClient,
    maxConcurrency: MAX_CONCURRENCY,
    model: LLM_MODEL,
    maxIterations: MAX_ITERATIONS,
    maxQueueSize: MAX_QUEUE_SIZE,
    persistedStatePath: PERSISTED_STATE_PATH,
    sandboxBaseDir: SANDBOX_BASE_DIR,
  });

  // Periodic task purging
  if (PURGE_OLD_TASKS_HOURS > 0) {
    const purgeIntervalMs = PURGE_OLD_TASKS_HOURS * 60 * 60 * 1000;
    setInterval(() => {
      const purged = orchestrator.purgeOldTasks(PURGE_OLD_TASKS_HOURS * 60 * 60 * 1000);
      if (purged > 0) {
        console.log(`[Purge] Removed ${purged} stale tasks.`);
      }
    }, purgeIntervalMs);
  }

  // ----- Create Express app -----
  const apiConfig: ApiConfig = {
    allowOrigin: CORS_ORIGIN,
    requireApiKey: REQUIRE_API_KEY,
    apiKey: API_KEY,
    rateLimitWindowMs: 60_000,
    maxRequestsPerWindow: 100,
  };
  const app = createApp(orchestrator, apiConfig);

  // ----- Start server -----
  const server = app.listen(PORT, () => {
    const pad = (s: string, len: number) => s.padEnd(len);

    console.log("╔══════════════════════════════════════════════════════╗");
    console.log("║         Rune v1.0.0 — Cloud Agent Platform           ║");
    console.log("╠══════════════════════════════════════════════════════╣");
    console.log(`║  Server:    http://localhost:${PORT}                     ║`.slice(0, 59) + "║");
    console.log(`║  Health:    http://localhost:${PORT}/api/health          ║`.slice(0, 59) + "║");
    console.log("╠══════════════════════════════════════════════════════╣");
    console.log(`║  LLM Model:    ${pad(LLM_MODEL, 32)}║`);
    console.log(`║  Max Workers:  ${pad(String(MAX_CONCURRENCY), 32)}║`);
    console.log(`║  Persistence:  ${pad(PERSISTED_STATE_PATH ? "enabled" : "disabled", 32)}║`);
    console.log(`║  Purge old:    ${pad(PURGE_OLD_TASKS_HOURS > 0 ? `after ${PURGE_OLD_TASKS_HOURS}h` : "disabled", 32)}║`);
    console.log(`║  Max Queue:    ${pad(String(MAX_QUEUE_SIZE), 32)}║`);
    console.log(`║  Max Iters:    ${pad(String(MAX_ITERATIONS), 32)}║`);
    console.log(`║  API Auth:     ${pad(REQUIRE_API_KEY ? "enabled" : "disabled", 32)}║`);
    console.log(`║  CORS Origin:  ${pad(CORS_ORIGIN, 32)}║`);
    console.log("╚══════════════════════════════════════════════════════╝");
    console.log("");

    if (REQUIRE_API_KEY) {
      console.log("🔒 API key authentication: ENABLED");
    } else {
      console.log("⚠ WARNING: API key authentication is DISABLED.");
      console.log("  Set API_KEY env var to enable authentication.\n");
    }
    if (CORS_ORIGIN === "*") {
      console.log("⚠ WARNING: CORS allows all origins. Set CORS_ORIGIN for production.\n");
    }
  });

  // ----- Graceful shutdown -----
  let shuttingDown = false;

  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;

    console.log(`\n${signal} received — shutting down gracefully...`);

    // Stop accepting new connections
    server.close(() => {
      console.log("HTTP server closed.");
    });

    // Drain in-flight tasks (wait up to 30s)
    console.log("Draining in-flight tasks...");
    try {
      await orchestrator.shutdown(30_000);
      console.log("All tasks drained.");
    } catch (err) {
      console.error("Error during task drain:", err);
    }

    process.exit(0);
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  // Catch unhandled rejections so they don't crash the process
  process.on("unhandledRejection", (reason, promise) => {
    console.error("[FATAL] Unhandled Promise rejection:", reason);
    // Don't crash in production — log and continue
  });

  process.on("uncaughtException", (err) => {
    console.error("[FATAL] Uncaught exception:", err);
    // For truly unrecoverable errors, shutdown gracefully
    shutdown("uncaughtException").catch(() => process.exit(1));
  });
}

main().catch((err) => {
  console.error("Fatal bootstrap error:", err);
  process.exit(1);
});
