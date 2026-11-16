import { it, expect } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { buildSync } from "esbuild";
import { withLock } from "../src/coordination";

it("持锁进程崩溃后两个窗口仍互斥，不删除后来者的活锁", async () => {
  const directory = await mkdtemp(join(tmpdir(), "helper-crash-"));
  const moduleFile = join(directory, "lock-api.cjs");
  buildSync({
    entryPoints: [resolve("src/coordination.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile: moduleFile,
    external: ["node:*"],
  });
  const child = spawn(
    process.execPath,
    [
      "-e",
      "const {withLock}=require(process.argv[1]);withLock(process.argv[2],'state',async()=>{console.log('LOCKED');setInterval(()=>{},1000);await new Promise(()=>{});});",
      moduleFile,
      directory,
    ],
    { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] },
  );
  try {
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.stdout.once("data", () => resolve());
    });
    const exited = new Promise<void>((resolve) =>
      child.once("exit", () => resolve()),
    );
    child.kill("SIGKILL");
    await exited;
    let active = 0;
    let finished = 0;
    let maximum = 0;
    await Promise.all(
      Array.from({ length: 4 }, () =>
        withLock(directory, "state", async () => {
          active++;
          maximum = Math.max(maximum, active);
          await new Promise((resolve) => setTimeout(resolve, 20));
          active--;
          finished++;
        }),
      ),
    );
    expect(finished).toBe(4);
    expect(maximum).toBe(1);
  } finally {
    child.kill();
    await rm(directory, { recursive: true, force: true });
  }
});
