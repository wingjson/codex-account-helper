import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { AgentClient } from "../../src/agents/client";
import { emptySettings } from "../../src/agents/contracts";

async function main(): Promise<void> {
  const [data, hostPath, root] = process.argv.slice(2) as [string, string, string];
  await mkdir(data, { recursive: true });
  const client = new AgentClient(data, process.execPath, hostPath);
  const info = await client.ping();
  const settings = emptySettings();
  settings.enabled = true;
  settings.executor = { tool: "grok", model: null, effort: null, instructions: "" };
  settings.tools.grok = process.execPath;
  await client.saveProjectConfig(root, settings, 0);
  const task = await client.createTask({ root, goal: "Survive fixture client reload", scope: ["work.txt"], criteria: [{ id: "C1", description: "finish once" }] });
  const input = { taskId: task.id, stepKey: "execute-original", role: "executor" as const, prompt: "fixture-controlled", expectedRevision: 1 };
  const run = await client.runRole(input);
  let last = run;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const page = await client.getRun(task.id, run.id);
    last = page.run;
    if (page.run.state === "running" && page.run.sessionId && page.run.pid) {
      const worker = JSON.parse(await readFile(join(root, "worker-starts.jsonl"), "utf8")) as { pid: number; sessionId: string };
      process.stdout.write(JSON.stringify({ host: info.pid, client: process.pid, task: task.id, run: run.id, session: page.run.sessionId, guard: page.run.pid, worker: worker.pid, input }) + "\n");
      setInterval(() => undefined, 1000);
      return;
    }
    await delay(25);
  }
  client.dispose();
  const diagnostic = await readFile(join(data, "worker-diagnostics.log"), "utf8").catch(() => "");
  throw new Error(`Fixture worker was not ready: ${last.state}: ${last.reason}; ${diagnostic}`);
}
void main().catch(error => { process.stderr.write(`Isolated reload client failed: ${String(error)}\n`); process.exitCode = 1; });
