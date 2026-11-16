import { appendFile, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { startAgentHost } from "../../src/agents/host";
import { GrokAdapter } from "../../src/agents/adapters/grok";
import { launch } from "../../src/agents/adapters/process";
import { hostBuild } from "../../src/agents/ipc";

async function main(): Promise<void> {
  const directory = resolve(process.argv[process.argv.indexOf("--data") + 1]!);
  const entry = process.argv[1]!;
  const grok = new GrokAdapter((command, args, options) => {
    const child = launch(command, [join(__dirname, "reload-acp.cjs"), ...args], options);
    child.stderr.on("data", (chunk: Buffer) => { void appendFile(join(directory, "worker-diagnostics.log"), chunk); });
    return child;
  });
  await startAgentHost({ directory, build: hostBuild(await readFile(entry)),
    idleMs: 60_000, adapters: { grok, codex: grok, claude: grok } });
  await appendFile(join(directory, "host-starts.jsonl"), JSON.stringify({ pid: process.pid }) + "\n");
}
void main().catch(() => { process.stderr.write("Isolated reload host failed\n"); process.exitCode = 1; });
