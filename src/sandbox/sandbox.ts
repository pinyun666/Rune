// ============================================================
// Sandbox — Local Process Sandbox + Docker Sandbox
// Features: path traversal protection (realpath), shell escaping,
//           container reuse, output truncation without kill.
// ============================================================

import { spawn, ChildProcess } from "child_process";
import * as fs from "fs/promises";
import * as path from "path";
import * as os from "os";
import { ISandbox, CommandResult, SandboxConfig } from "../models/types";

// ----- Security Helpers -----

/** Resolve a path and verify it stays within the workspace root.
 *  Uses realpath to prevent symlink escapes. */
async function resolveSecurePath(
  workspaceRoot: string,
  relativePath: string
): Promise<string> {
  const resolvedRoot = await fs.realpath(workspaceRoot);
  const fullPath = path.resolve(resolvedRoot, relativePath);
  
  // Normalize for case-insensitive filesystems (Windows)
  const normRoot = process.platform === "win32" ? resolvedRoot.toLowerCase() : resolvedRoot;
  
  try {
    const realPath = await fs.realpath(fullPath);
    const normPath = process.platform === "win32" ? realPath.toLowerCase() : realPath;
    if (!normPath.startsWith(normRoot + path.sep) && normPath !== normRoot) {
      throw new Error(`Access denied: path outside work directory`);
    }
    return realPath;
  } catch (err: any) {
    if (err.message?.includes("Access denied")) throw err;
    // File doesn't exist yet — check the unresolved path
    const normalized = path.resolve(resolvedRoot, relativePath);
    const normPath = process.platform === "win32" ? normalized.toLowerCase() : normalized;
    if (!normPath.startsWith(normRoot + path.sep) && normPath !== normRoot) {
      throw new Error(`Access denied: path outside work directory`);
    }
    return normalized;
  }
}

/** Escapes a string for safe use in a shell command.
 *  Wraps in single quotes and escapes embedded single quotes. */
function escapeShellArg(arg: string): string {
  // Replace single quotes with '\'' (end quote, escaped quote, start quote)
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

// ----- Local Process Sandbox -----
// Executes commands in a temporary directory using child_process.
// Provides filesystem isolation via a dedicated temp workdir.

export class LocalSandbox implements ISandbox {
  private workDir: string;
  private resolvedWorkDir: string | null = null;
  private env: Record<string, string>;
  private defaultTimeoutMs: number;

  constructor(config: SandboxConfig) {
    this.workDir = config.workDir;
    this.env = config.env || {};
    this.defaultTimeoutMs = config.timeoutMs || 60_000;
  }

  async init(): Promise<void> {
    await fs.mkdir(this.workDir, { recursive: true });
    this.resolvedWorkDir = await fs.realpath(this.workDir);
  }

  private async getResolvedRoot(): Promise<string> {
    if (!this.resolvedWorkDir) {
      this.resolvedWorkDir = await fs.realpath(this.workDir);
    }
    return this.resolvedWorkDir;
  }

  async executeCommand(
    command: string,
    options?: { cwd?: string; timeoutMs?: number }
  ): Promise<CommandResult> {
    const cwd = options?.cwd || this.workDir;
    const timeoutMs = options?.timeoutMs || this.defaultTimeoutMs;

    return new Promise<CommandResult>((resolve) => {
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let resolved = false;

      const child = spawn(command, {
        shell: true,
        cwd,
        env: { ...process.env, ...this.env },
        stdio: ["ignore", "pipe", "pipe"],
      });

      const timer = setTimeout(() => {
        timedOut = true;
        // On Windows, SIGKILL doesn't exist; use taskkill via spawn
        try {
          if (process.platform === "win32") {
            spawn("taskkill", ["/pid", String(child.pid), "/f", "/t"]);
          } else {
            child.kill("SIGKILL");
          }
        } catch {
          // Best-effort
        }
      }, timeoutMs);

      child.stdout?.on("data", (data: Buffer) => {
        stdout += data.toString();
        // Truncate output but don't kill the process
        if (stdout.length > 1_000_000) {
          stdout = stdout.slice(0, 1_000_000) + "\n... [output truncated]";
          child.stdout?.removeAllListeners("data");
        }
      });

      child.stderr?.on("data", (data: Buffer) => {
        stderr += data.toString();
        if (stderr.length > 1_000_000) {
          stderr = stderr.slice(0, 1_000_000) + "\n... [stderr truncated]";
          child.stderr?.removeAllListeners("data");
        }
      });

      const finalize = (exitCode: number | null) => {
        if (resolved) return;
        resolved = true;
        clearTimeout(timer);
        resolve({
          stdout: stdout.trim(),
          stderr: stderr.trim(),
          exitCode: exitCode ?? -1,
          timedOut,
        });
      };

      child.on("close", (exitCode) => finalize(exitCode));
      child.on("error", (err) => {
        if (resolved) return;
        resolved = true;
        clearTimeout(timer);
        resolve({
          stdout: stdout.trim(),
          stderr: `Process error: ${err.message}`,
          exitCode: -1,
          timedOut: false,
        });
      });
    });
  }

  async readFile(filePath: string): Promise<string> {
    const root = await this.getResolvedRoot();
    const fullPath = await resolveSecurePath(root, filePath);
    return fs.readFile(fullPath, "utf-8");
  }

  async writeFile(filePath: string, content: string): Promise<void> {
    const root = await this.getResolvedRoot();
    const fullPath = await resolveSecurePath(root, filePath);
    await fs.mkdir(path.dirname(fullPath), { recursive: true });
    await fs.writeFile(fullPath, content, "utf-8");
  }

  async listFiles(dirPath: string = "."): Promise<string[]> {
    const root = await this.getResolvedRoot();
    const fullPath = await resolveSecurePath(root, dirPath);

    const entries = await fs.readdir(fullPath, { withFileTypes: true });
    const result = entries.map((e) => {
      const suffix = e.isDirectory() ? "/" : "";
      return `${e.name}${suffix}`;
    });
    // Sort for consistent output
    result.sort((a, b) => {
      const aDir = a.endsWith("/") ? 0 : 1;
      const bDir = b.endsWith("/") ? 0 : 1;
      if (aDir !== bDir) return aDir - bDir;
      return a.localeCompare(b);
    });
    return result;
  }

  async grep(pattern: string, filePath?: string): Promise<string> {
    const root = await this.getResolvedRoot();
    const targetPath = filePath || ".";
    const fullPath = await resolveSecurePath(root, targetPath);

    // Validate regex to prevent ReDoS
    try {
      new RegExp(pattern);
    } catch {
      // Invalid regex — treat as plain text search
      const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      try { new RegExp(escaped); } catch { return `Invalid search pattern: "${pattern}"`; }
      pattern = escaped;
    }

    try {
      const stat = await fs.stat(fullPath);
      const results: string[] = [];

      if (stat.isDirectory()) {
        await this.grepDir(fullPath, pattern, results, root);
      } else {
        const content = await fs.readFile(fullPath, "utf-8");
        const lines = content.split("\n");
        const regex = new RegExp(pattern, "i");
        for (let i = 0; i < lines.length; i++) {
          if (regex.test(lines[i])) {
            results.push(`${filePath}:${i + 1}:${lines[i].trim()}`);
          }
        }
      }

      return results.length > 0
        ? results.slice(0, 200).join("\n")
        : `No matches found for "${pattern}"`;
    } catch (err: any) {
      return `Grep error: ${err.message}`;
    }
  }

  private async grepDir(
    dirPath: string,
    pattern: string,
    results: string[],
    root: string,
    depth: number = 0
  ): Promise<void> {
    if (results.length >= 200 || depth > 20) return;

    const entries = await fs.readdir(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      if (results.length >= 200) break;

      // Skip hidden files, .git, node_modules
      if (
        entry.name.startsWith(".") ||
        entry.name === "node_modules" ||
        entry.name === ".git"
      )
        continue;

      const entryPath = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        await this.grepDir(entryPath, pattern, results, root, depth + 1);
      } else {
        try {
          const content = await fs.readFile(entryPath, "utf-8");
          const lines = content.split("\n");
          const regex = new RegExp(pattern, "i");
          for (let i = 0; i < lines.length && results.length < 200; i++) {
            if (regex.test(lines[i])) {
              const relPath = path.relative(root, entryPath);
              results.push(`${relPath}:${i + 1}:${lines[i].trim()}`);
            }
          }
        } catch {
          // Skip binary/unreadable files
        }
      }
    }
  }

  async cleanup(): Promise<void> {
    try {
      await fs.rm(this.workDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup
    }
  }
}

// ----- Docker Sandbox -----
// Provides stronger isolation using Docker containers.
// Uses a long-running container with docker exec for performance.

export class DockerSandbox implements ISandbox {
  private workDir: string;
  private containerName: string;
  private image: string;
  private initialized = false;
  private containerRunning = false;

  constructor(config: SandboxConfig & { image?: string }) {
    this.workDir = config.workDir;
    this.image = config.image || "node:22-alpine";
    this.containerName = `agent-sandbox-${path.basename(this.workDir)}`;
  }

  async init(): Promise<void> {
    await fs.mkdir(this.workDir, { recursive: true });

    // Check if docker is available
    try {
      await this.runDocker(["info"]);
    } catch {
      throw new Error("Docker is not available. Use LocalSandbox instead.");
    }

    // Remove existing container if any
    try {
      await this.runDocker(["rm", "-f", this.containerName]);
    } catch {
      // Ignore
    }

    // Create and start a long-running container (NOT one-shot)
    // Runs a simple idle command to keep the container alive
    await this.runDocker([
      "run", "-d",
      "--name", this.containerName,
      "-v", `${await fs.realpath(this.workDir)}:/workspace`,
      "-w", "/workspace",
      "--network", "none",
      "--memory", "512m",
      "--cpus", "1",
      "--restart", "no",
      this.image,
      "tail", "-f", "/dev/null", // keep container alive
    ]);

    this.containerRunning = true;
    this.initialized = true;
  }

  async executeCommand(
    command: string,
    options?: { cwd?: string; timeoutMs?: number }
  ): Promise<CommandResult> {
    const cwd = options?.cwd || "/workspace";
    const timeoutMs = options?.timeoutMs || 60_000;

    if (!this.containerRunning) await this.init();

    try {
      const stdout = await this.runDocker(
        ["exec", "-w", cwd, this.containerName, "sh", "-c", command],
        timeoutMs
      );
      return { stdout: stdout.trim(), stderr: "", exitCode: 0, timedOut: false };
    } catch (err: any) {
      return {
        stdout: "",
        stderr: err.message,
        exitCode: err.code || -1,
        timedOut: err.message.includes("timed out"),
      };
    }
  }

  async readFile(filePath: string): Promise<string> {
    const result = await this.executeCommand(
      `cat ${escapeShellArg(filePath)}`
    );
    if (result.exitCode !== 0) throw new Error(`File not found: ${filePath}`);
    return result.stdout;
  }

  async writeFile(filePath: string, content: string): Promise<void> {
    // Write to host filesystem (which is volume-mounted into the container)
    const workDirReal = await fs.realpath(this.workDir);
    const fullPath = path.join(workDirReal, filePath);
    const resolvedPath = await fs.realpath(workDirReal).catch(() => workDirReal);
    if (!path.resolve(fullPath).startsWith(resolvedPath + path.sep) &&
        path.resolve(fullPath) !== resolvedPath) {
      throw new Error("Access denied: path outside work directory");
    }
    await fs.mkdir(path.dirname(fullPath), { recursive: true });
    await fs.writeFile(fullPath, content, "utf-8");
  }

  async listFiles(dirPath: string = "."): Promise<string[]> {
    const result = await this.executeCommand(
      `ls -1 ${escapeShellArg(dirPath)} 2>/dev/null || echo ""`
    );
    const files = result.stdout.split("\n").filter(Boolean);
    // Append / to directories
    const withDirs = await Promise.all(
      files.map(async (f) => {
        const check = await this.executeCommand(
          `test -d ${escapeShellArg(`${dirPath}/${f}`)} && echo "DIR" || echo "FILE"`
        );
        return check.stdout.includes("DIR") ? `${f}/` : f;
      })
    );
    withDirs.sort((a, b) => {
      const aDir = a.endsWith("/") ? 0 : 1;
      const bDir = b.endsWith("/") ? 0 : 1;
      if (aDir !== bDir) return aDir - bDir;
      return a.localeCompare(b);
    });
    return withDirs;
  }

  async grep(pattern: string, filePath?: string): Promise<string> {
    // Use grep inside the container with properly escaped arguments
    const target = filePath || ".";
    const escapedPattern = pattern.replace(/'/g, "'\\''");
    const escapedTarget = target.replace(/'/g, "'\\''");
    const result = await this.executeCommand(
      `grep -rn '${escapedPattern}' '${escapedTarget}' 2>/dev/null || echo "No matches found"`
    );
    return result.stdout || "No matches found";
  }

  async cleanup(): Promise<void> {
    if (this.containerRunning) {
      try {
        await this.runDocker(["stop", "-t", "5", this.containerName]);
        await this.runDocker(["rm", "-f", this.containerName]);
      } catch {
        // Ignore
      }
      this.containerRunning = false;
    }
    try {
      await fs.rm(this.workDir, { recursive: true, force: true });
    } catch {
      // Ignore
    }
  }

  private async runDocker(args: string[], timeoutMs?: number): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      let settled = false;
      const child = spawn("docker", args, {
        stdio: ["ignore", "pipe", "pipe"],
      });

      let stdout = "";
      let stderr = "";

      const timer = timeoutMs
        ? setTimeout(() => {
            if (settled) return;
            settled = true;
            try { child.kill("SIGKILL"); } catch {}
            reject(new Error("Docker command timed out"));
          }, timeoutMs)
        : null;

      child.stdout?.on("data", (d: Buffer) => { stdout += d.toString(); });
      child.stderr?.on("data", (d: Buffer) => { stderr += d.toString(); });

      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (code === 0) resolve(stdout);
        else reject(new Error(stderr || stdout || `exit code ${code}`));
      });

      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        reject(err);
      });
    });
  }
}

// ----- Sandbox Factory -----
export function createSandbox(
  config: SandboxConfig & { type?: "local" | "docker"; image?: string }
): ISandbox {
  if (config.type === "docker") {
    return new DockerSandbox({ ...config, image: config.image });
  }
  return new LocalSandbox(config);
}
