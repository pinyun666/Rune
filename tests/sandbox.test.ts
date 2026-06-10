// ============================================================
// Tests: Sandbox (LocalSandbox)
// ============================================================

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { LocalSandbox } from "../src/sandbox/sandbox";
import * as path from "path";
import * as os from "os";
import * as fs from "fs";

function makeTempDir() {
  const dir = path.join(os.tmpdir(), `test-sb-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

describe("LocalSandbox", () => {
  let sandbox: LocalSandbox;
  let workDir: string;

  beforeEach(async () => {
    workDir = makeTempDir();
    sandbox = new LocalSandbox({ workDir, timeoutMs: 30_000 });
    await sandbox.init();
  });

  afterEach(async () => {
    try { await sandbox.cleanup(); } catch {}
  });

  describe("init", () => {
    it("should create work directory", () => {
      expect(fs.existsSync(workDir)).toBe(true);
    });
  });

  describe("executeCommand", () => {
    it("should execute echo and capture stdout", async () => {
      const result = await sandbox.executeCommand("echo test-output");
      expect(result.stdout).toBe("test-output");
      expect(result.exitCode).toBe(0);
    });

    it("should capture stderr", async () => {
      const result = await sandbox.executeCommand("echo error >&2");
      expect(result.stderr).toContain("error");
    });

    it("should return non-zero exit code for failing command", async () => {
      const result = await sandbox.executeCommand("exit 42");
      expect(result.exitCode).toBe(42);
    });

    it("should respect timeout", async () => {
      // Use a node one-liner that sleeps for 10 seconds (cross-platform)
      const result = await sandbox.executeCommand(
        "node -e \"setTimeout(() => {}, 10000)\"",
        { timeoutMs: 500 }
      );
      expect(result.timedOut).toBe(true);
    }, 15_000);

    it("should work in specified cwd", async () => {
      const subDir = path.join(workDir, "subdir");
      fs.mkdirSync(subDir);
      // Write a marker file
      fs.writeFileSync(path.join(subDir, "marker.txt"), "found");
      const result = await sandbox.executeCommand("cat marker.txt", { cwd: subDir });
      expect(result.stdout).toBe("found");
    });
  });

  describe("readFile", () => {
    it("should read a file", async () => {
      const filePath = path.join(workDir, "test.txt");
      fs.writeFileSync(filePath, "hello sandbox");
      const content = await sandbox.readFile("test.txt");
      expect(content).toBe("hello sandbox");
    });

    it("should reject paths outside workDir", async () => {
      await expect(sandbox.readFile("../../../etc/passwd")).rejects.toThrow(
        "Access denied"
      );
    });
  });

  describe("writeFile", () => {
    it("should write a file", async () => {
      await sandbox.writeFile("output.txt", "created by sandbox");
      const content = fs.readFileSync(path.join(workDir, "output.txt"), "utf-8");
      expect(content).toBe("created by sandbox");
    });

    it("should create parent directories", async () => {
      await sandbox.writeFile("deep/nested/file.txt", "deep content");
      expect(fs.existsSync(path.join(workDir, "deep/nested/file.txt"))).toBe(true);
    });

    it("should reject paths outside workDir", async () => {
      await expect(
        sandbox.writeFile("../../../etc/hacked.txt", "malicious")
      ).rejects.toThrow("Access denied");
    });
  });

  describe("listFiles", () => {
    it("should list files in directory", async () => {
      fs.writeFileSync(path.join(workDir, "a.txt"), "");
      fs.writeFileSync(path.join(workDir, "b.txt"), "");
      fs.mkdirSync(path.join(workDir, "subdir"));

      const files = await sandbox.listFiles(".");
      expect(files).toContain("a.txt");
      expect(files).toContain("b.txt");
      expect(files).toContain("subdir/");
    });
  });

  describe("grep", () => {
    it("should find pattern in files", async () => {
      fs.writeFileSync(path.join(workDir, "src.ts"), "// FIXME: broken\nconst x = 1;");

      const result = await sandbox.grep("FIXME", "src.ts");
      expect(result).toContain("FIXME");
      expect(result).toContain("src.ts");
    });

    it("should search recursively in directories", async () => {
      fs.mkdirSync(path.join(workDir, "sub"));
      fs.writeFileSync(path.join(workDir, "a.txt"), "contains SECRET here");
      fs.writeFileSync(path.join(workDir, "sub/b.txt"), "also SECRET there");

      const result = await sandbox.grep("SECRET", ".");
      expect(result).toContain("SECRET");
    });
  });

  describe("cleanup", () => {
    it("should remove work directory", async () => {
      await sandbox.cleanup();
      expect(fs.existsSync(workDir)).toBe(false);
    });
  });
});
