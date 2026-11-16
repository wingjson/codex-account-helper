import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Compile the auditable Windows lifetime guard with the OS compiler; return its absolute output path. */
export async function buildGuard(directory) {
  if (process.platform !== "win32") throw new Error("This release's process guard targets Windows.");
  await mkdir(directory, { recursive: true });
  const output = resolve(directory, "worker-guard.exe");
  const compiler = join(process.env.WINDIR ?? "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
  await promisify(execFile)(compiler, ["/nologo", "/target:exe", "/platform:x64", "/optimize+", `/out:${output}`, fileURLToPath(new URL("./WorkerGuard.cs", import.meta.url))], { windowsHide: true });
  return output;
}
