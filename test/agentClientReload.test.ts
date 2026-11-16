import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createServer, type Socket } from "node:net";
import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { build } from "esbuild";
import { buildGuard } from "../tools/build-guard.mjs";
import { AgentClient } from "../src/agents/client";
import { AgentStore } from "../src/agents/store";
import { emptySettings, type RunInput, type WorkerAdapter, type WorkerResult } from "../src/agents/contracts";
import * as windowsHost from "../src/agents/windowsHost";
import { startAgentHost } from "../src/agents/host";
import { endpoint, localToken } from "../src/agents/ipc";

interface Started { host: number; client: number; task: string; run: string; session: string; guard: number; worker: number; input: RunInput }
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(check: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) { if (await check()) return; await delay(25); }
  throw new Error("Isolated fixture condition timed out");
}
async function killTree(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null || !alive(child.pid)) return;
  const killer = spawn(join(process.env["SystemRoot"]!, "System32", "taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "pipe" });
  killer.stdout.resume(); killer.stderr.resume(); killer.stdin.end();
  expect(await new Promise<number | null>((resolve, reject) => { killer.once("error", reject); killer.once("close", resolve); })).toBe(0);
}

describe.skipIf(process.platform !== "win32")("client reload outside host lifetime", { timeout: 60_000 }, () => {
  let root = "", guard = "", hostPath = "", clientPath = "";
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "helper-reload-fixture-"));
    hostPath = join(root, "reload host 中文.cjs"); clientPath = join(root, "reload client.cjs");
    guard = await buildGuard(root);
    await copyFile(resolve("test/fixtures/agents/reload-acp.cjs"), join(root, "reload-acp.cjs"));
    for (const [entry, outfile] of [["agent-reload-host.ts", hostPath], ["agent-reload-client.ts", clientPath]]) {
      await build({ entryPoints: [resolve("test/fixtures", entry!)], outfile, bundle: true, platform: "node", format: "cjs", target: "node22", external: ["node:*"], define: { "require.main": "undefined" }, logLevel: "silent" });
    }
  }, 60_000);
  afterAll(async () => {
    if (root && !root.startsWith(join(tmpdir(), "helper-reload-fixture-"))) throw new Error("Refusing cleanup outside test workspace");
    if (root) await rm(root, { recursive: true, force: true });
  });

  it("holds concurrent requests behind the same build verification before trusting the connection", async () => {
    const data = join(root, "concurrent verification");
    await localToken(data, true);
    const sockets = new Set<Socket>(), methods: string[] = [];
    let release!: () => void, entered!: () => void;
    const checking = new Promise<void>(resolve => { entered = resolve; });
    const server = createServer(socket => {
      sockets.add(socket); socket.on("error", () => undefined);
      let buffer = "";
      socket.on("data", chunk => {
        buffer += chunk.toString("utf8");
        let end: number;
        while ((end = buffer.indexOf("\n")) >= 0) {
          const request = JSON.parse(buffer.slice(0, end)) as { id: string; method: string };
          buffer = buffer.slice(end + 1); methods.push(request.method);
          const respond = (result: unknown): void => { socket.write(JSON.stringify({ id: request.id, ok: true, result }) + "\n"); };
          if (request.method === "ping") { release = () => respond({ protocol: 1, build: "old-build", pid: process.pid, running: true }); entered(); }
          else respond(null);
        }
      });
    });
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(endpoint(data), resolve); });
    const client = new AgentClient(data, process.execPath, "unused-fixture-host", "new-build");
    try {
      const first = client.ping();
      const firstResult = first.catch((error: unknown) => error);
      await checking;
      const second = client.getProjectConfig("unused-fixture-project");
      const secondResult = second.catch((error: unknown) => error);
      release();
      expect(await firstResult).toBeInstanceOf(Error);
      expect(await secondResult).toBeInstanceOf(Error);
      expect(methods).toEqual(["ping"]);
    } finally {
      client.dispose(); for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });

  it("replaces an idle host using the previous launch contract even when its bundle bytes match", async () => {
    const data = join(root, "previous idle contract");
    const oldBuild = createHash("sha256").update(await readFile(hostPath)).digest("hex");
    const oldHost = await startAgentHost({ directory: data, build: oldBuild });
    const client = new AgentClient(data, process.execPath, hostPath);
    let pid: number | undefined;
    try {
      pid = (await client.ping()).pid;
      expect(pid).not.toBe(process.pid);
      expect((await client.ping()).pid).toBe(pid);
    } finally {
      await client.request("shutdown", {}); client.dispose(); await oldHost.close();
      if (pid && pid !== process.pid) await until(() => !alive(pid!));
    }
  });

  it("refuses an active previous-contract host without shutting it down or starting another", async () => {
    const data = join(root, "previous active contract"), project = join(root, "active project");
    await mkdir(project); await writeFile(join(project, "work.txt"), "");
    const held: WorkerAdapter = { async probe() { throw new Error("unused"); }, async start() {
      let release!: (result: WorkerResult) => void;
      const done = new Promise<WorkerResult>(resolve => { release = resolve; });
      return { pid: process.pid, done, async cancel() { release({ state: "cancelled", text: "", reason: "fixture cancellation" }); return true; } };
    } };
    const oldBuild = createHash("sha256").update(await readFile(hostPath)).digest("hex");
    const oldHost = await startAgentHost({ directory: data, build: oldBuild, adapters: { grok: held, codex: held, claude: held } });
    const oldClient = new AgentClient(data, process.execPath, hostPath, oldBuild);
    const settings = emptySettings(); settings.enabled = true;
    settings.executor = { tool: "grok", model: null, effort: null, instructions: "" }; settings.tools.grok = process.execPath;
    const next = new AgentClient(data, process.execPath, hostPath);
    const start = vi.spyOn(windowsHost, "startWindowsAgentHost");
    let taskId: string | undefined;
    try {
      await oldClient.saveProjectConfig(project, settings, 0);
      const task = await oldClient.createTask({ root: project, goal: "Keep original active host", scope: ["work.txt"], criteria: [{ id: "C1", description: "still running" }] }); taskId = task.id;
      const run = await oldClient.runRole({ taskId, stepKey: "held", role: "executor", prompt: "hold", expectedRevision: 1 });
      await until(async () => (await oldClient.getRun(taskId!, run.id)).run.state === "running");
      await expect(next.ping()).rejects.toThrow("旧版协作任务仍在运行");
      await expect(next.ping()).rejects.toThrow("旧版协作任务仍在运行");
      await expect(next.getProjectConfig(project)).rejects.toThrow("旧版协作任务仍在运行");
      expect(await oldClient.ping()).toMatchObject({ pid: process.pid, running: true, build: oldBuild });
      expect(start).not.toHaveBeenCalled();
    } finally {
      start.mockRestore(); next.dispose();
      if (taskId) await oldClient.cancelTask(taskId);
      oldClient.dispose(); await oldHost.close();
    }
  });

  it("attaches to the one host already created when the launcher acknowledgement is lost", async () => {
    const data = join(root, "lost acknowledgement");
    await mkdir(data);
    const realStart = windowsHost.startWindowsAgentHost;
    let pid: number | undefined;
    const start = vi.spyOn(windowsHost, "startWindowsAgentHost").mockImplementationOnce(async (...args) => {
      pid = await realStart(...args);
      await until(async () => (await readFile(join(data, "host-starts.jsonl"), "utf8").catch(() => "")).length > 0);
      throw new Error("fixture lost acknowledgement");
    });
    const client = new AgentClient(data, process.execPath, hostPath);
    try {
      expect((await client.ping()).pid).toBe(pid);
      expect((await client.ping()).pid).toBe(pid);
      expect(start).toHaveBeenCalledTimes(1);
      expect((await readFile(join(data, "host-starts.jsonl"), "utf8")).trim().split("\n")).toHaveLength(1);
    } finally {
      start.mockRestore();
      if (pid && alive(pid)) { await client.request("shutdown", {}); client.dispose(); await until(() => !alive(pid!)); }
      client.dispose();
    }
  });

  it("keeps the same Grok run alive after its client tree and enclosing kill-on-close job die", async () => {
    const project = join(root, "project with spaces 中文"), data = join(root, "private data 中文");
    await mkdir(project); await writeFile(join(project, "work.txt"), "");
    const parent = spawn(guard, ["--job", randomUUID(), "--owner", String(process.pid), "--birth", String(Math.round(Date.now() - process.uptime() * 1000)), process.execPath, clientPath, data, hostPath, project], { windowsHide: true, stdio: "pipe" });
    let diagnostic = ""; parent.stderr.on("data", chunk => { diagnostic += String(chunk); });
    const parentClosed = new Promise(resolve => parent.once("close", resolve));
    const client = new AgentClient(data, process.execPath, hostPath);
    let started: Started | undefined;
    try {
      started = await new Promise<Started>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Fixture startup timed out: " + diagnostic)), 25_000);
        let text = "";
        parent.stdout.on("data", chunk => { text += String(chunk); if (text.includes("\n")) { clearTimeout(timer); resolve(JSON.parse(text.trim()) as Started); } });
        parent.once("error", reject);
        parent.once("close", code => { clearTimeout(timer); reject(new Error(`Fixture startup exited ${code}: ${diagnostic}`)); });
      });
      expect(started.session).toBe("isolated-reload-session");
      expect(alive(started.worker)).toBe(true);
      await killTree(parent); await parentClosed;
      await until(() => !alive(started!.client));
      expect(alive(started.host), "host must outlive taskkill /T and the enclosing client Job").toBe(true);
      expect(alive(started.worker), "original Grok ACP worker must survive client reload").toBe(true);
      expect((await client.ping()).pid).toBe(started.host);
      expect((await client.getRun(started.task, started.run)).run).toMatchObject({ id: started.run, state: "running", sessionId: started.session });
      expect((await client.runRole(started.input)).id).toBe(started.run);
      expect((await readFile(join(data, "host-starts.jsonl"), "utf8")).trim().split("\n")).toHaveLength(1);
      expect((await readFile(join(project, "worker-starts.jsonl"), "utf8")).trim().split("\n")).toHaveLength(1);
      await writeFile(join(project, "finish-worker"), "finish");
      await until(async () => (await client.getRun(started!.task, started!.run)).run.state === "succeeded");
      expect((await client.getRun(started.task, started.run)).run).toMatchObject({ result: "RELOAD_SURVIVED", sessionId: started.session });
      await until(() => !alive(started!.worker));
      client.dispose();
      const reconnected = new AgentClient(data, process.execPath, hostPath);
      try { expect((await reconnected.getRun(started.task, started.run)).run.result).toBe("RELOAD_SURVIVED"); }
      finally { reconnected.dispose(); }
      expect((await new AgentStore(data).task(started.task)).runs).toHaveLength(1);
      expect(await readFile(join(project, "work.txt"), "utf8")).toBe("finished-once\n");
      await client.cancelTask(started.task);

      await rm(join(project, "finish-worker"));
      const task = await client.createTask({ root: project, goal: "Verify explicit cancel", scope: ["work.txt"], criteria: [{ id: "C2", description: "stop owned worker" }] });
      const run = await client.runRole({ taskId: task.id, stepKey: "cancel-owned", role: "executor", prompt: "fixture-controlled", expectedRevision: 1 });
      await until(async () => (await client.getRun(task.id, run.id)).run.state === "running");
      const lines = (await readFile(join(project, "worker-starts.jsonl"), "utf8")).trim().split("\n");
      const cancelledPid = (JSON.parse(lines[1]!) as { pid: number }).pid;
      expect((await client.cancelTask(task.id)).state).toBe("cancelled");
      expect((await client.getRun(task.id, run.id)).run.state).toBe("cancelled");
      await until(() => !alive(cancelledPid));
    } finally {
      await killTree(parent);
      const hostStarts = await readFile(join(data, "host-starts.jsonl"), "utf8").catch(() => "");
      const ownedHost = started?.host ?? (hostStarts ? (JSON.parse(hostStarts.trim()) as { pid: number }).pid : undefined);
      if (ownedHost && alive(ownedHost)) {
        for (const task of await client.listTasks(project)) if (task.state === "active") await client.cancelTask(task.id);
        await client.request("shutdown", {}); client.dispose(); await until(() => !alive(ownedHost));
      }
      client.dispose();
    }
  });
});
