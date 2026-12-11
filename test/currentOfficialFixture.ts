import { copyFile, mkdir, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";

/** Copy all shipped JS chunks, preferring original backups from a repaired installation. */
export async function copyCurrentOfficial(source: string, target: string): Promise<void> {
  const files = ["package.json", "out/extension.js"];
  for (const directory of ["webview/assets", "webview/assets/async"]) {
    for (const entry of await readdir(join(source, directory), { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".js")) {files.push(join(directory, entry.name));}
    }
  }
  for (const directory of ["out", "webview/assets/async"]) {await mkdir(join(target, directory), { recursive: true });}
  for (let offset = 0; offset < files.length; offset += 16) {
    await Promise.all(files.slice(offset, offset + 16).map(async file => {
      const backup = join(source, ".codex-helper-backup", file);
      await copyFile(existsSync(backup) ? backup : join(source, file), join(target, file));
    }));
  }
}
