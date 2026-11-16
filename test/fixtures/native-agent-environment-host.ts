import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { startAgentHost } from "../../src/agents/host";
import { hostBuild } from "../../src/agents/ipc";

async function main(): Promise<void> {
  const index = process.argv.indexOf("--data");
  const directory = process.argv[index + 1];
  const entry = process.argv[1];
  if (index < 0 || !directory || !entry) throw new Error("Missing isolated test host arguments");
  const root = resolve(directory);
  await mkdir(root, { recursive: true });
  const path = process.env["PATH"] ?? "";
  await writeFile(join(root, "runtime-observation.json"), JSON.stringify({
    pid: process.pid,
    zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    winterOffset: new Date(Date.UTC(2026, 0, 15, 12)).getTimezoneOffset(),
    summerOffset: new Date(Date.UTC(2026, 6, 15, 12)).getTimezoneOffset(),
    pathUnchanged: path === "C:\\Windows\\system32;D:\\FreshParentTail",
    dynamicTailRetained: path.includes("D:\\FreshParentTail"),
    proxyExpected: process.env["HTTP_PROXY"] === "http://proxy.example.invalid:8080" && process.env["HTTPS_PROXY"] === "http://proxy.example.invalid:8080",
  }));
  const build = hostBuild(await readFile(entry));
  await startAgentHost({ directory: root, build, idleMs: 1000 });
}

void main().catch(() => { process.stderr.write("Isolated environment host failed\n"); process.exitCode = 1; });
