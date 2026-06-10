// ============================================================
// Tool Registry — Extensible tool system
// Features: SSRF protection, size limits, timeout validation,
//           proper error logging.
// ============================================================

import * as net from "net";
import * as url from "url";
import {
  IToolHandler,
  ToolCall,
  ToolDefinition,
  ToolResult,
  ISandbox,
} from "../models/types";

// ----- SSRF Protection -----
// Blocklist of private/special-use IP ranges and hostnames
const BLOCKED_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  "0.0.0.0",
  "169.254.169.254", // AWS IMDS
  "metadata.google.internal", // GCP metadata
  "metadata", // common metadata alias
  "100.100.100.200", // Alibaba Cloud metadata
]);

const BLOCKED_CIDRS = [
  { prefix: "10.", mask: 8 },
  { prefix: "172.16.", mask: 12 }, // 172.16.0.0 - 172.31.255.255
  { prefix: "192.168.", mask: 16 },
  { prefix: "127.", mask: 8 },
  { prefix: "169.254.", mask: 16 },
  { prefix: "0.", mask: 8 },
];

// Common API ports that are safe to allow
const ALLOWED_PORTS = new Set([80, 443, 8080, 3000, 8443, 9090, 5000, 8000, 8888]);

function isPrivateIP(hostname: string): boolean {
  // Check known blocked hosts first
  if (BLOCKED_HOSTS.has(hostname.toLowerCase())) return true;

  // Parse as IP
  const parts = hostname.split(".");
  if (parts.length !== 4) return false; // not an IP — DNS name

  for (const part of parts) {
    const num = parseInt(part, 10);
    if (isNaN(num) || num < 0 || num > 255) return false; // not a valid IP
  }

  // Check CIDR blocks
  for (const cidr of BLOCKED_CIDRS) {
    const cidrParts = cidr.prefix.split(".").filter(Boolean);
    let match = true;
    for (let i = 0; i < cidrParts.length && i < parts.length; i++) {
      if (parts[i] !== cidrParts[i]) {
        match = false;
        break;
      }
    }
    if (match) return true;
  }

  // Check 172.16-31 range
  if (parts[0] === "172") {
    const second = parseInt(parts[1], 10);
    if (second >= 16 && second <= 31) return true;
  }

  return false;
}

function isValidFetchURL(targetUrl: string): { valid: boolean; error?: string } {
  if (!targetUrl.startsWith("http://") && !targetUrl.startsWith("https://")) {
    return { valid: false, error: "URL must start with http:// or https://" };
  }

  try {
    const parsed = new url.URL(targetUrl);

    // Allow common API ports, block everything else
    const port = parsed.port ? parseInt(parsed.port, 10) : (parsed.protocol === "https:" ? 443 : 80);
    if (!ALLOWED_PORTS.has(port)) {
      return { valid: false, error: `Blocked port ${port}. Allowed ports: ${[...ALLOWED_PORTS].join(", ")}.` };
    }

    // Check for private IP
    if (isPrivateIP(parsed.hostname)) {
      return { valid: false, error: `Access to private/internal network "${parsed.hostname}" is blocked.` };
    }

    return { valid: true };
  } catch {
    return { valid: false, error: "Invalid URL format" };
  }
}

// ----- Tool Registry -----
export class ToolRegistry {
  private tools: Map<string, IToolHandler> = new Map();

  register(tool: IToolHandler): void {
    if (this.tools.has(tool.definition.name)) {
      throw new Error(`Tool already registered: ${tool.definition.name}`);
    }
    this.tools.set(tool.definition.name, tool);
  }

  unregister(name: string): boolean {
    return this.tools.delete(name);
  }

  get(name: string): IToolHandler | undefined {
    return this.tools.get(name);
  }

  getDefinitions(): ToolDefinition[] {
    return Array.from(this.tools.values()).map((t) => t.definition);
  }

  async execute(call: ToolCall, sandbox: ISandbox): Promise<ToolResult> {
    const tool = this.tools.get(call.name);
    if (!tool) {
      return {
        tool_call_id: call.id,
        content: "",
        error: `Unknown tool: ${call.name}. Available tools: ${Array.from(this.tools.keys()).join(", ")}`,
      };
    }

    try {
      return await tool.execute(call, sandbox);
    } catch (err: any) {
      // Log the raw error for debugging
      console.error(`[ToolRegistry] Tool "${call.name}" execution error:`, err.message);
      return {
        tool_call_id: call.id,
        content: "",
        error: `Tool execution error: ${err.message}`,
      };
    }
  }

  getToolNames(): string[] {
    return Array.from(this.tools.keys());
  }
}

// ----- Built-in Tools -----

// --- execute_command ---
export const executeCommandTool: IToolHandler = {
  definition: {
    name: "execute_command",
    description:
      "Execute a shell command in the sandbox environment. " +
      "Use for running scripts, git commands, installing packages, building code, etc. " +
      "Returns stdout, stderr, and exit code.",
    parameters: {
      type: "object",
      properties: {
        command: {
          type: "string",
          description:
            "The shell command to execute. Multiple commands can be chained with && or ;.",
        },
        timeout_ms: {
          type: "number",
          description:
            "Optional timeout in milliseconds (default: 60000, max: 300000).",
        },
      },
      required: ["command"],
    },
  },

  async execute(call: ToolCall, sandbox: ISandbox): Promise<ToolResult> {
    const command = call.arguments.command as string;
    let timeoutMs = (call.arguments.timeout_ms as number) || undefined;

    // Clamp timeout to safe range
    if (timeoutMs !== undefined) {
      if (timeoutMs <= 0) timeoutMs = undefined;
      else timeoutMs = Math.min(timeoutMs, 300_000); // max 5 minutes
    }

    const result = await sandbox.executeCommand(command, { timeoutMs });

    let content = "";
    if (result.stdout) content += result.stdout;
    if (result.stderr) content += (content ? "\n[STDERR]\n" : "") + result.stderr;
    if (result.timedOut) content += "\n[Command timed out]";
    content += `\n[Exit code: ${result.exitCode}]`;

    return { tool_call_id: call.id, content: content || "(no output)" };
  },
};

// --- read_file ---
export const readFileTool: IToolHandler = {
  definition: {
    name: "read_file",
    description:
      "Read the contents of a file. Returns the file content as text. " +
      "Use to inspect source files, configuration, logs, etc.",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Path to the file, relative to the workspace root.",
        },
      },
      required: ["path"],
    },
  },

  async execute(call: ToolCall, sandbox: ISandbox): Promise<ToolResult> {
    const filePath = call.arguments.path as string;
    try {
      const content = await sandbox.readFile(filePath);
      const truncated =
        content.length > 100_000
          ? content.slice(0, 100_000) + "\n... [file truncated]"
          : content;
      return { tool_call_id: call.id, content: truncated };
    } catch (err: any) {
      return {
        tool_call_id: call.id,
        content: "",
        error: `Failed to read file "${filePath}": ${err.message}`,
      };
    }
  },
};

// --- write_file ---
export const writeFileTool: IToolHandler = {
  definition: {
    name: "write_file",
    description:
      "Write content to a file. Creates parent directories as needed. " +
      "Use to create source files, configuration, reports, etc. " +
      "Maximum content size: 10 MB.",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Path to the file, relative to the workspace root.",
        },
        content: {
          type: "string",
          description: "The full content to write to the file.",
        },
      },
      required: ["path", "content"],
    },
  },

  async execute(call: ToolCall, sandbox: ISandbox): Promise<ToolResult> {
    const filePath = call.arguments.path as string;
    const content = call.arguments.content as string;

    // Size limit: 10 MB
    if (content.length > 10_000_000) {
      return {
        tool_call_id: call.id,
        content: "",
        error: `File content too large (${content.length} bytes). Maximum is 10 MB.`,
      };
    }

    try {
      await sandbox.writeFile(filePath, content);
      const lines = content.split("\n").length;
      return {
        tool_call_id: call.id,
        content: `File written: ${filePath} (${lines} lines, ${content.length} bytes)`,
      };
    } catch (err: any) {
      return {
        tool_call_id: call.id,
        content: "",
        error: `Failed to write file "${filePath}": ${err.message}`,
      };
    }
  },
};

// --- list_files ---
export const listFilesTool: IToolHandler = {
  definition: {
    name: "list_files",
    description:
      "List files and directories in a given path. " +
      "Use to explore the workspace structure.",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Directory path, relative to the workspace root (default: '.').",
        },
      },
      required: [],
    },
  },

  async execute(call: ToolCall, sandbox: ISandbox): Promise<ToolResult> {
    const dirPath = (call.arguments.path as string) || ".";
    try {
      const files = await sandbox.listFiles(dirPath);
      return {
        tool_call_id: call.id,
        content: files.length > 0 ? files.join("\n") : "(empty directory)",
      };
    } catch (err: any) {
      return {
        tool_call_id: call.id,
        content: "",
        error: `Failed to list files: ${err.message}`,
      };
    }
  },
};

// --- search_content ---
export const grepTool: IToolHandler = {
  definition: {
    name: "search_content",
    description:
      "Search for a pattern in files. Returns matching lines with file paths and line numbers. " +
      "Use to find TODO items, function definitions, error messages, etc.",
    parameters: {
      type: "object",
      properties: {
        pattern: {
          type: "string",
          description: "The text or regex pattern to search for.",
        },
        path: {
          type: "string",
          description: "Optional file or directory path to search in (default: entire workspace).",
        },
      },
      required: ["pattern"],
    },
  },

  async execute(call: ToolCall, sandbox: ISandbox): Promise<ToolResult> {
    const pattern = call.arguments.pattern as string;
    const filePath = call.arguments.path as string | undefined;
    try {
      const result = await sandbox.grep(pattern, filePath);
      return { tool_call_id: call.id, content: result };
    } catch (err: any) {
      return {
        tool_call_id: call.id,
        content: "",
        error: `Search failed: ${err.message}`,
      };
    }
  },
};

// --- web_fetch (with SSRF protection) ---
export const webFetchTool: IToolHandler = {
  definition: {
    name: "web_fetch",
    description:
      "Fetch content from a public URL. Returns the response body as text. " +
      "Use to read documentation, API responses, or web pages. " +
      "Private/internal network addresses are blocked for security.",
    parameters: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: "The public URL to fetch (must start with http:// or https://).",
        },
      },
      required: ["url"],
    },
  },

  async execute(call: ToolCall, _sandbox: ISandbox): Promise<ToolResult> {
    const targetUrl = call.arguments.url as string;

    // SSRF validation
    const validation = isValidFetchURL(targetUrl);
    if (!validation.valid) {
      return {
        tool_call_id: call.id,
        content: "",
        error: validation.error!,
      };
    }

    try {
      const response = await fetch(targetUrl, {
        headers: { "User-Agent": "CloudAgentPlatform/1.0" },
        signal: AbortSignal.timeout(30_000),
      });
      const text = await response.text();
      // Strip HTML tags for readability
      const stripped = text.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
      const truncated = stripped.slice(0, 50_000);
      return { tool_call_id: call.id, content: truncated };
    } catch (err: any) {
      return {
        tool_call_id: call.id,
        content: "",
        error: `Failed to fetch "${targetUrl}": ${err.message}`,
      };
    }
  },
};

// --- complete ---
export const completeTool: IToolHandler = {
  definition: {
    name: "complete",
    description:
      "Signal that the task is complete and return the final result. " +
      "Call this tool when you have finished all requested work. " +
      "Provide a summary of what was accomplished.",
    parameters: {
      type: "object",
      properties: {
        summary: {
          type: "string",
          description: "A summary of what was accomplished and the final result.",
        },
      },
      required: ["summary"],
    },
  },

  async execute(call: ToolCall, _sandbox: ISandbox): Promise<ToolResult> {
    return {
      tool_call_id: call.id,
      content: `Task marked as complete. Summary: ${call.arguments.summary}`,
    };
  },
};

// ----- Create default tool registry -----
export function createDefaultToolRegistry(): ToolRegistry {
  const registry = new ToolRegistry();
  registry.register(executeCommandTool);
  registry.register(readFileTool);
  registry.register(writeFileTool);
  registry.register(listFilesTool);
  registry.register(grepTool);
  registry.register(webFetchTool);
  registry.register(completeTool);
  return registry;
}
