import { createHash } from "node:crypto";
import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Snapshot } from "./contracts";

const excluded = new Set([".git", "node_modules", ".superpowers", ".venv", "venv", "__pycache__", "out", "dist", "target", ".codex", ".claude", ".ssh"]);
/** 判断认证/密钥文件名；输入名称；返回是否排除；不抛异常。 */
function secret(name: string): boolean {
  return /^\.env(?:\.|$)|^(?:auth|credentials|secrets)(?:\.|$)|\.(?:pem|p12|pfx|key)$/i.test(name);
}
/** 确认物理路径属于根目录；输入根目录/路径；无返回；越界时抛 Error。 */
function checkInside(root: string, path: string): void {
  const part = relative(root, path);
  if (isAbsolute(part) || part === ".." || part.startsWith(`..${sep}`)) {throw new Error("任务范围不能超出项目目录。");}
}
/** 对明确任务范围做只含哈希的快照；输入根目录与相对文件/目录；返回有序哈希表；越界/超限/文件错误抛出。 */
export async function captureSnapshot(root: string, scope: string[]): Promise<Snapshot> {
  const physicalRoot = await realpath(root);
  const output: Snapshot = {};
  let bytes = 0;
  const visit = async (path: string): Promise<void> => {
    const info = await lstat(path).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") {return null;} throw error; });
    if (!info) {return;}
    const physical = await realpath(path); checkInside(physicalRoot, physical);
    const name = path.split(sep).at(-1) ?? "";
    if (excluded.has(name) || secret(name)) {return;}
    if (info.isSymbolicLink()) {return;} // 明确 scope 已验证，不递归符号链接，避免循环。
    if (info.isDirectory()) { for (const name of (await readdir(path)).sort()) {await visit(join(path, name));} return; }
    if (!info.isFile()) {return;}
    bytes += info.size;
    if (bytes > 32 * 1024 * 1024 || Object.keys(output).length >= 1000) {throw new Error("任务范围过大，请缩小到相关文件或模块（最多 1000 个文件、32 MiB）。");}
    output[relative(physicalRoot, physical).split(sep).join("/")] = createHash("sha256").update(await readFile(physical)).digest("hex");
  };
  for (const part of scope) {
    if (isAbsolute(part)) {throw new Error("任务范围必须是项目内的相对路径。");}
    const path = resolve(physicalRoot, part); checkInside(physicalRoot, path);
    if (secret(part.split(/[\\/]/).at(-1) ?? "")) {throw new Error("协作快照不能采集认证或密钥文件。");}
    await visit(path);
  }
  return Object.fromEntries(Object.entries(output).sort(([a], [b]) => a.localeCompare(b)));
}
/** 哈希规范化快照；输入有序文件哈希表；返回产物 ID；不抛异常。 */
export function artifactId(snapshot: Snapshot): string {
  return createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
}
