import { randomBytes, createHash } from "node:crypto";
import { mkdir, open, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { z } from "zod";
import { runSchema, eventSchema } from "./contracts";

export const pingSchema = z.object({ protocol: z.literal(1), build: z.string(), pid: z.number().int().positive(), running: z.boolean() });
export const runPageSchema = z.object({ run: runSchema.omit({ events: true, prompt: true }), events: z.array(eventSchema), cursor: z.number().int().nonnegative() });
export const barrierSchema = z.object({ id: z.string().uuid(), home: z.string().min(1) }).strict();
export const requestSchema = z.object({ id: z.string().uuid(), token: z.string().regex(/^[a-f0-9]{64}$/), method: z.enum(["ping", "get_config", "list_projects", "save_config", "capabilities", "create_task", "run_role", "finalize_plan", "get_run", "list_tasks", "cancel_task", "reconcile_unknown", "close_task", "auth_prepare", "auth_finish", "shutdown"]), params: z.unknown() }).strict();
export type Method = z.infer<typeof requestSchema>["method"];
export const responseSchema = z.object({ id: z.string().uuid(), ok: z.boolean(), result: z.unknown().optional(), error: z.string().optional() }).strict();

/** Fingerprint the bundle and service-owned Windows startup contract; input is bundle bytes; returns a SHA256 identity; does not throw for valid bytes. */
export function hostBuild(content: Uint8Array): string {
  return createHash("sha256").update("agent-host:windows-wmi-startup-v1\0").update(content).digest("hex");
}

/** 生成同机命名管道地址；输入私有目录；返回 endpoint，不开放 TCP；不抛异常。 */
export function endpoint(directory: string): string {
  const physical = resolve(directory);
  const hash = createHash("sha256").update(process.platform === "win32" ? physical.toLowerCase() : physical).digest("hex").slice(0, 32);
  return process.platform === "win32" ? `\\\\.\\pipe\\codex-team-${hash}` : join(tmpdir(), `codex-team-${hash}.sock`);
}

/** 创建或读取本机 IPC 能力密钥；输入目录及是否允许创建；返回密钥或空值；文件/格式错误传播，不展示值。 */
export async function localToken(directory: string, create: boolean): Promise<string | null> {
  const path = join(directory, "ipc-token");
  if (create) {
    await mkdir(directory, { recursive: true });
    try { const handle = await open(path, "wx", 0o600); try { await handle.writeFile(randomBytes(32).toString("hex"), "utf8"); await handle.sync(); } finally { await handle.close(); } }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") {throw error;} }
  }
  const value = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT" && !create) {return null;} throw error; });
  if (value === null) {return null;}
  if (!/^[a-f0-9]{64}$/.test(value)) {throw new Error("本机协作连接密钥格式无效。");}
  return value;
}
