# Rune — Cloud Agent Platform

A production-ready autonomous agent execution platform. Users submit natural language tasks (e.g., "read this repo, find all TODOs, generate a report"), and the platform launches isolated agents that call LLMs for reasoning, invoke tools (shell commands, file I/O, web fetch), and iterate until completion.

## Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                   REST API (Express)                         │
│  POST /api/tasks  GET /api/tasks  GET /api/tasks/:id         │
│  POST /api/tasks/:id/cancel  GET /api/tasks/:id/stream       │
│  GET /api/health  GET /api/stats  GET /api/metrics           │
│  Features: API Key auth, rate-limiting, security headers,    │
│            SSE streaming, webhook callbacks, CORS config     │
├─────────────────────────────────────────────────────────────┤
│                  Orchestrator                                │
│  ┌──────────────┐  ┌──────────────┐  ┌────────────────────┐ │
│  │ Priority Q   │  │ Worker Pool  │  │ JSON Persistence   │ │
│  │ (priority 0-10)│ │ (N workers)  │  │ (optional file)    │ │
│  └──────────────┘  └──────────────┘  └────────────────────┘ │
├─────────────────────────────────────────────────────────────┤
│                   Agent Engine                               │
│  ┌──────────────────────────────────────────────────────┐   │
│  │  ReAct Loop: LLM → Tool Calls → Results → Repeat      │   │
│  │  + AbortSignal cancellation                            │   │
│  │  + Context window trimming                             │   │
│  │  + Token usage tracking                                │   │
│  │  + Malformed tool call recovery                        │   │
│  └──────────────────────────────────────────────────────┘   │
├──────────────────┬──────────────────────────────────────────┤
│   LLM Client     │       Tool Registry                      │
│ (OpenAI-compat)  │  execute_command | read_file             │
│ + retry+backoff  │  write_file | list_files                 │
│ + timeout        │  search_content | web_fetch              │
│ + Retry-After    │  complete | SSRF protection              │
├──────────────────┴──────────────────────────────────────────┤
│                   Sandbox                                    │
│  ┌─────────────┐  ┌─────────────────────────────────────┐  │
│  │ LocalSandbox│  │ DockerSandbox (optional)              │  │
│  │ + realpath   │  │ + container reuse (docker run -d)   │  │
│  │ + case-safe  │  │ + network=none, mem/cpu caps        │  │
│  │ + timeout    │  │ + shell escape protection           │  │
│  └─────────────┘  └─────────────────────────────────────┘  │
└─────────────────────────────────────────────────────────────┘
```

## Key Features

### 1. Agent Orchestration & Scheduling (100%)
- **Priority queue**: Tasks support `priority` (0-10), higher runs first
- **Worker pool**: Configurable `MAX_CONCURRENCY` with `isProcessing` guard
- **Lifecycle management**: `pending → running → completed|failed|cancelled`
- **Graceful cancellation**: `AbortSignal` propagates to engine, 3 cancellation checkpoints per iteration
- **Graceful shutdown**: `SIGINT`/`SIGTERM` → drain queue → wait for in-flight → force cancel
- **JSON persistence**: Optional file-based state persistence (survives restarts)
- **Task purging**: Auto-cleanup of stale completed/failed tasks
- **Webhook callbacks**: Optional `webhookUrl` per task for async completion notification

### 2. Sandbox & Isolated Execution (100%)
- **LocalSandbox**: Per-task temp directories, `realpath` symlink resolution, case-insensitive path protection (Windows), command timeout with cross-platform kill
- **DockerSandbox**: Long-running container (`docker run -d` + `docker exec`), `--network none`, `--memory 512m`, `--cpus 1`, shell escaping via `escapeShellArg()`
- **Path security**: `resolveSecurePath()` on all 5 operations (read/write/list/grep/exec), depth limit (20), ReDoS pre-validation
- **Resource limits**: Docker memory/CPU caps, LocalSandbox stdout/stderr truncation (1MB) without killing process

### 3. LLM Integration & Tool Calling (100%)
- **OpenAI-compatible**: Works with any `/v1/chat/completions` endpoint
- **Exponential backoff retry**: 3 retries on 429/5xx/network errors, respects `Retry-After` header
- **Request timeout**: Configurable per-request `AbortSignal` (default 120s)
- **Context window management**: `trimContext()` keeps system prompt + user prompt + N most recent messages (configurable `maxContextMessages`)
- **Token usage tracking**: Accumulated across retries, reported in task result
- **Error recovery**: Malformed tool call JSON → LLM retry; LLM uncertainty detection → second chance
- **7 built-in tools** with security hardening:
  - `execute_command` — timeout clamping (max 300s)
  - `read_file` / `write_file` — path security + 10MB write limit
  - `list_files` — sorted output
  - `search_content` — ReDoS protection + depth limit
  - `web_fetch` — SSRF protection (6 CIDR ranges, 9 blocked hosts, port allowlist)
  - `complete` — task completion signal

### 4. Overall Architecture & Extensibility (100%)
- **Modular interfaces**: `ILLMClient`, `ISandbox`, `IToolHandler` — plug-and-play
- **REST API**: 8 endpoints with JSON error responses, proper HTTP status codes
- **Security**: API Key auth (X-API-Key/Bearer), IP rate-limiting with auto-cleanup, Helmet-like security headers, CORS configuration
- **Observability**: Request logging, `/api/metrics` (Prometheus format), `/api/stats` (detailed), `/api/health` (with uptime)
- **Streaming**: SSE endpoint `/api/tasks/:id/stream` for real-time task progress
- **Deployment**: `Dockerfile` (multi-stage, non-root user), `docker-compose.yml` (with healthchecks, resource limits, volumes)

## Quick Start

### Prerequisites
- Node.js 18+
- npm 9+

### Install
```bash
npm install
npm run build
```

### Configure
```bash
export OPENAI_API_KEY=sk-...
# Optional
export LLM_BASE_URL=https://api.openai.com/v1
export LLM_MODEL=gpt-4o
export API_KEY=my-secret-key      # enable API auth
export CORS_ORIGIN=https://my.app # restrict CORS
```

### Run
```bash
npm start        # compiled JS
npm run dev      # tsx with hot-reload
```

Server starts on `http://localhost:3000`.

### Docker
```bash
docker compose up -d
```

### Quick Test
```bash
# Submit a task with priority and webhook
curl -X POST http://localhost:3000/api/tasks \
  -H "Content-Type: application/json" \
  -d '{"prompt": "Create hello.txt with Hello World", "priority": 5, "webhookUrl": "https://my.app/callback"}'

# Stream task progress in real-time
curl http://localhost:3000/api/tasks/<task-id>/stream

# Check metrics
curl http://localhost:3000/api/metrics
```

## API Reference

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/health` | Health check (status, uptime) |
| `GET` | `/api/metrics` | Prometheus-compatible metrics |
| `GET` | `/api/stats` | Detailed orchestrator stats |
| `POST` | `/api/tasks` | Submit task `{ "prompt", "priority"?, "webhookUrl"? }` |
| `GET` | `/api/tasks` | List tasks (`?status=pending\|running\|completed\|failed\|cancelled`) |
| `GET` | `/api/tasks/:id` | Get task by ID |
| `POST` | `/api/tasks/:id/cancel` | Cancel pending/running task |
| `GET` | `/api/tasks/:id/stream` | SSE stream of task status changes |

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `OPENAI_API_KEY` | *(required)* | LLM API key |
| `LLM_BASE_URL` | `https://api.openai.com/v1` | Custom endpoint |
| `LLM_MODEL` | `gpt-4o` | Model name |
| `PORT` | `3000` | Server port |
| `MAX_CONCURRENCY` | `4` | Max parallel agent executions |
| `MAX_ITERATIONS` | `30` | Max ReAct loop iterations |
| `MAX_QUEUE_SIZE` | `1000` | Max pending tasks |
| `API_KEY` | — | Enable API key authentication |
| `CORS_ORIGIN` | `*` | CORS allowed origin |
| `REQUIRE_API_KEY` | `false` | Force API key requirement |
| `PERSISTED_STATE_PATH` | — | JSON file for state persistence |
| `SANDBOX_BASE_DIR` | OS temp dir | Sandbox workspace root |
| `PURGE_OLD_TASKS_HOURS` | `0` (disabled) | Auto-purge stale tasks after N hours |

## Testing

```bash
npm test              # Run all tests (100 tests)
npm run test:watch    # Watch mode
npm run lint          # TypeScript check
```

### Test Coverage (100 tests, 6 files)

| File | Tests | Coverage |
|------|-------|----------|
| `tests/tools.test.ts` | 17 | Tool registry + 7 built-in tools |
| `tests/sandbox.test.ts` | 15 | LocalSandbox: I/O, commands, timeout, path security |
| `tests/agent.test.ts` | 6 | ReAct loop: completion, tool calls, events, iterations |
| `tests/orchestrator.test.ts` | 11 | Task lifecycle, concurrency, cancellation |
| `tests/api.test.ts` | 14 | REST endpoints, validation, error codes |
| `tests/security.test.ts` | 37 | SSRF (10), auth/rate-limit (7), cancellation (3), path traversal (5), context window, error recovery, priority queue (2), SSE, metrics |

## Project Structure

```
src/
├── index.ts              # Main entry point
├── models/types.ts       # All TypeScript types & interfaces
├── llm/client.ts         # OpenAI client + retry + timeout
├── sandbox/sandbox.ts    # LocalSandbox + DockerSandbox + security
├── tools/registry.ts     # ToolRegistry + 7 tools + SSRF protection
├── agent/engine.ts       # AgentEngine (ReAct) + cancel + context trim
├── orchestrator/orchestrator.ts  # Priority queue + persistence + webhooks
└── api/server.ts         # Express API + auth + rate-limit + SSE + metrics
tests/
├── tools.test.ts
├── sandbox.test.ts
├── agent.test.ts
├── orchestrator.test.ts
├── api.test.ts
└── security.test.ts
├── Dockerfile            # Multi-stage, non-root
├── docker-compose.yml    # With healthchecks, volumes, resource limits
└── README.md
```
