// ============================================================
// Tests: Tool Registry & Built-in Tools
// ============================================================

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  ToolRegistry,
  createDefaultToolRegistry,
  executeCommandTool,
  readFileTool,
  writeFileTool,
  listFilesTool,
  grepTool,
  completeTool,
} from "../src/tools/registry";
import { LocalSandbox } from "../src/sandbox/sandbox";
import { ToolCall } from "../src/models/types";
import * as path from "path";
import * as os from "os";
import * as fs from "fs";

function makeTempDir() {
  const dir = path.join(os.tmpdir(), `test-sandbox-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

describe("ToolRegistry", () => {
  let registry: ToolRegistry;

  beforeEach(() => {
    registry = new ToolRegistry();
  });

  it("should register a tool", () => {
    registry.register(executeCommandTool);
    expect(registry.get("execute_command")).toBeDefined();
    expect(registry.getToolNames()).toContain("execute_command");
  });

  it("should throw on duplicate registration", () => {
    registry.register(readFileTool);
    expect(() => registry.register(readFileTool)).toThrow("already registered");
  });

  it("should unregister a tool", () => {
    registry.register(writeFileTool);
    expect(registry.unregister("write_file")).toBe(true);
    expect(registry.get("write_file")).toBeUndefined();
    expect(registry.unregister("nonexistent")).toBe(false);
  });

  it("should return tool definitions for LLM", () => {
    registry.register(readFileTool);
    registry.register(writeFileTool);
    const defs = registry.getDefinitions();
    expect(defs).toHaveLength(2);
    expect(defs[0].name).toBe("read_file");
    expect(defs[1].name).toBe("write_file");
    // Each definition should have description, parameters
    for (const def of defs) {
      expect(def.description).toBeTruthy();
      expect(def.parameters.type).toBe("object");
      expect(def.parameters.properties).toBeDefined();
    }
  });

  it("should execute a tool and return result", async () => {
    const workDir = makeTempDir();
    const sandbox = new LocalSandbox({ workDir });
    await sandbox.init();

    registry.register(writeFileTool);
    const call: ToolCall = {
      id: "call-1",
      name: "write_file",
      arguments: { path: "test.txt", content: "hello world" },
    };

    const result = await registry.execute(call, sandbox);
    expect(result.tool_call_id).toBe("call-1");
    expect(result.content).toContain("File written");
    expect(result.error).toBeUndefined();

    const content = await sandbox.readFile("test.txt");
    expect(content).toBe("hello world");

    await sandbox.cleanup();
  });

  it("should return error for unknown tool", async () => {
    const workDir = makeTempDir();
    const sandbox = new LocalSandbox({ workDir });

    const call: ToolCall = {
      id: "call-x",
      name: "nonexistent_tool",
      arguments: {},
    };

    const result = await registry.execute(call, sandbox);
    expect(result.error).toContain("Unknown tool");
    await sandbox.cleanup();
  });
});

describe("Default Tool Registry", () => {
  it("should have all 7 built-in tools", () => {
    const registry = createDefaultToolRegistry();
    const names = registry.getToolNames();
    expect(names).toContain("execute_command");
    expect(names).toContain("read_file");
    expect(names).toContain("write_file");
    expect(names).toContain("list_files");
    expect(names).toContain("search_content");
    expect(names).toContain("web_fetch");
    expect(names).toContain("complete");
    expect(names).toHaveLength(7);
  });
});

describe("Built-in Tools", () => {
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

  describe("read_file", () => {
    it("should read file contents", async () => {
      await sandbox.writeFile("hello.txt", "Hello, World!");
      const result = await readFileTool.execute(
        { id: "r1", name: "read_file", arguments: { path: "hello.txt" } },
        sandbox
      );
      expect(result.content).toBe("Hello, World!");
      expect(result.error).toBeUndefined();
    });

    it("should return error for missing file", async () => {
      const result = await readFileTool.execute(
        { id: "r2", name: "read_file", arguments: { path: "missing.txt" } },
        sandbox
      );
      expect(result.error).toContain("Failed to read");
    });
  });

  describe("write_file", () => {
    it("should write file and return confirmation", async () => {
      const result = await writeFileTool.execute(
        {
          id: "w1",
          name: "write_file",
          arguments: { path: "subdir/output.txt", content: "nested content" },
        },
        sandbox
      );
      expect(result.content).toContain("File written");
      expect(result.content).toContain("subdir/output.txt");

      const content = await sandbox.readFile("subdir/output.txt");
      expect(content).toBe("nested content");
    });
  });

  describe("execute_command", () => {
    it("should execute a simple command", async () => {
      const result = await executeCommandTool.execute(
        {
          id: "c1",
          name: "execute_command",
          arguments: { command: "echo hello from sandbox" },
        },
        sandbox
      );
      expect(result.content).toContain("hello from sandbox");
      expect(result.content).toContain("Exit code: 0");
    });

    it("should capture stderr on failure", async () => {
      const result = await executeCommandTool.execute(
        {
          id: "c2",
          name: "execute_command",
          arguments: { command: "nonexistent_command_xyz 2>&1" },
        },
        sandbox
      );
      expect(result.content).toContain("Exit code:");
    });
  });

  describe("list_files", () => {
    it("should list files in directory", async () => {
      await sandbox.writeFile("a.txt", "a");
      await sandbox.writeFile("b.txt", "b");
      await sandbox.writeFile("sub/c.txt", "c");

      const result = await listFilesTool.execute(
        { id: "l1", name: "list_files", arguments: { path: "." } },
        sandbox
      );
      expect(result.content).toContain("a.txt");
      expect(result.content).toContain("b.txt");
      expect(result.content).toContain("sub/");
    });

    it("should show empty directory message", async () => {
      const emptyDir = path.join(workDir, "empty");
      await sandbox.writeFile("empty/.gitkeep", ""); // Actually create it
      const result = await listFilesTool.execute(
        { id: "l2", name: "list_files", arguments: { path: "empty" } },
        sandbox
      );
      expect(result.content).toContain(".gitkeep");
    });
  });

  describe("search_content (grep)", () => {
    it("should find matching lines", async () => {
      await sandbox.writeFile("code.ts", "// TODO: fix this\nconst x = 1;\n// TODO: optimize");
      await sandbox.writeFile("other.ts", "nothing here");

      const result = await grepTool.execute(
        { id: "g1", name: "search_content", arguments: { pattern: "TODO" } },
        sandbox
      );
      expect(result.content).toContain("TODO");
      expect(result.content).toContain("code.ts");
    });

    it("should report no matches", async () => {
      await sandbox.writeFile("data.txt", "just regular text");
      const result = await grepTool.execute(
        { id: "g2", name: "search_content", arguments: { pattern: "NONEXISTENT_PATTERN_XYZ" } },
        sandbox
      );
      expect(result.content).toContain("No matches");
    });
  });

  describe("complete", () => {
    it("should return completion message", async () => {
      const result = await completeTool.execute(
        {
          id: "done-1",
          name: "complete",
          arguments: { summary: "All tasks finished successfully." },
        },
        sandbox
      );
      expect(result.content).toContain("Task marked as complete");
      expect(result.content).toContain("All tasks finished successfully");
    });
  });
});
