import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as childProcess from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { startWindowsAgentHost } from "../src/agents/windowsHost";

vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

describe.skipIf(process.platform !== "win32")("independent Windows host launcher", { timeout: 30_000 }, () => {
  let root = "";
  beforeAll(async () => { root = await mkdtemp(join(tmpdir(), "helper-host-launch 中文 ")); });
  afterAll(async () => {
    if (root && !root.startsWith(join(tmpdir(), "helper-host-launch 中文 "))) throw new Error("Refusing cleanup outside test workspace");
    if (root) await rm(root, { recursive: true, force: true });
  });

  it("preserves literal CRT argv and a scoped UTF8 environment without placing payload in launcher argv", async () => {
    const output = join(root, "observed.json");
    const secret = 'fixture秘密"`$();\nnot-a-command';
    const args = ["", "space value", 'quoted"value', "trailing\\", 'slash\\"quote', "many\\\\", "中文", "$(not a shell); &|>"];
    const spawn = vi.mocked(childProcess.spawn); spawn.mockClear();
    try {
      const pid = await startWindowsAgentHost(process.execPath, [resolve("test/fixtures/windows-host-observer.cjs"), output, ...args], root, { ...process.env, TEST_HOST_SECRET: secret });
      expect(pid).toBeGreaterThan(0);
      let observed = "";
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && !observed) { observed = await readFile(output, "utf8").catch(() => ""); if (!observed) await delay(25); }
      expect(JSON.parse(observed)).toEqual({ args, cwd: root, secret });
      const [command, helperArgs, options] = spawn.mock.calls[0]!;
      expect(command).toBe(join(process.env["SystemRoot"]!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"));
      expect(options).toMatchObject({ windowsHide: true });
      const script = Buffer.from((helperArgs as string[]).at(-1)!, "base64").toString("utf16le");
      for (const sensitive of [secret, output, root]) { expect(JSON.stringify(helperArgs)).not.toContain(sensitive); expect(script).not.toContain(sensitive); }
      expect(process.env["TEST_HOST_SECRET"]).toBeUndefined();
    } finally { spawn.mockClear(); }
  });

  it("reports a sanitized failure and makes no fallback launch when WMI rejects the executable", async () => {
    const spawn = vi.mocked(childProcess.spawn); spawn.mockClear();
    const secret = "fixture-private-environment";
    try {
      const missing = join(root, "missing private command.exe");
      const error = await startWindowsAgentHost(missing, [], root, { ...process.env, TEST_HOST_SECRET: secret }).then(() => undefined, (error: unknown) => error);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain("未重复启动");
      expect((error as Error).message).not.toContain(secret);
      expect((error as Error).message).not.toContain(missing);
      expect(spawn).toHaveBeenCalledTimes(1);
    } finally { spawn.mockClear(); }
  });
});
