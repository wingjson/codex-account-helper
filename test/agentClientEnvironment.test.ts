import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { build } from "esbuild";
import { AgentClient } from "../src/agents/client";
import { localToken } from "../src/agents/ipc";

describe.skipIf(process.platform !== "win32")("inherited helper panel host environment", { timeout: 60_000 }, () => {
  const workspace = resolve(".superpowers/sdd/2026-10-31-latest-official-bridge");
  let root = "";
  let hostPath = "";
  beforeAll(async () => {
    await mkdir(workspace, { recursive: true });
    root = await mkdtemp(join(workspace, "fresh-agent-environment-test-"));
    hostPath = join(root, "environment-host.cjs");
    await build({ entryPoints: [resolve("test/fixtures/native-agent-environment-host.ts")], outfile: hostPath,
      bundle: true, platform: "node", format: "cjs", target: "node22", external: ["node:*"], define: { "require.main": "undefined" }, logLevel: "silent" });
  }, 60_000);
  afterAll(async () => {
    if (root && !root.startsWith(workspace + sep)) throw new Error("Refusing cleanup outside test workspace");
    if (root) await rm(root, { recursive: true, force: true });
  }, 60_000);

  it("starts an actual new daemon preserving the caller's path, timezone and proxy", async () => {
    const data = join(root, "private");
    expect(await localToken(data, false)).toBeNull();
    const client = new AgentClient(data, process.execPath, hostPath);
    let pid: number | undefined;
    vi.stubEnv("TZ", "Etc/UTC");
    vi.stubEnv("PATH", "C:\\Windows\\system32;D:\\FreshParentTail");
    vi.stubEnv("HTTP_PROXY", "http://proxy.example.invalid:8080");
    vi.stubEnv("HTTPS_PROXY", "http://proxy.example.invalid:8080");
    try {
      const info = await client.ping();
      pid = info.pid;
      expect(pid).not.toBe(process.pid);
      const observed = JSON.parse(await readFile(join(data, "runtime-observation.json"), "utf8")) as Record<string, unknown>;
      expect(observed["pid"]).toBe(pid);
      expect(observed["zone"]).toBe("UTC");
      expect(observed["winterOffset"]).toBe(0);
      expect(observed["summerOffset"]).toBe(0);
      expect(observed["pathUnchanged"]).toBe(true);
      expect(observed["dynamicTailRetained"]).toBe(true);
      expect(observed["proxyExpected"]).toBe(true);
      expect(process.env["TZ"]).toBe("Etc/UTC");
      expect(process.env["PATH"]).toBe("C:\\Windows\\system32;D:\\FreshParentTail");
      expect(process.env["HTTP_PROXY"]).toBe("http://proxy.example.invalid:8080");
    } finally {
      if (pid !== undefined) await client.request("shutdown", {});
      client.dispose();
      vi.unstubAllEnvs();
      if (pid !== undefined) {
        const deadline = Date.now() + 5000;
        let exited = false;
        while (Date.now() < deadline) {
          try { process.kill(pid, 0); }
          catch { exited = true; break; }
          await delay(25);
        }
        expect(exited, "Owned isolated host must exit after protocol shutdown").toBe(true);
      }
    }
  });
});
