import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from "node:child_process";
import { access } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { randomUUID } from "node:crypto";
import { record } from "../../models";
import type { WorkerEvent, WorkerHandle, WorkerRequest, WorkerResult } from "../contracts";

export type Launcher = (command: string, args: string[], options: SpawnOptionsWithoutStdio) => ChildProcessWithoutNullStreams;
/** 仅供确认尚未发送的连接预检使用，单位为毫秒。 */
export const preflightRetryDelays = [1000, 2000] as const;
const ownerBirth = Math.round(Date.now() - process.uptime() * 1000);
export const launch: Launcher = (command, args, options) => process.platform === "win32"
  ? spawn(join(__dirname, "worker-guard.exe"), ["--job", options.env?.["CODEX_TEAM_JOB_ID"] ?? randomUUID(), "--owner", String(process.pid), "--birth", String(ownerBirth), command, ...args], { ...options, stdio: "pipe" })
  : spawn(command, args, { ...options, stdio: "pipe" });

/** 只接受原生绝对可执行路径；输入文件名；无返回；路径不存在或 shell 包装器时抛 Error。 */
export async function checkExecutable(command: string): Promise<void> {
  if (!isAbsolute(command) || (process.platform === "win32" && !command.toLowerCase().endsWith(".exe"))) {
    throw new Error("请选择原生可执行文件的绝对路径，不能填写 shell 命令或 .cmd。");
  }
  await access(command);
}

/** 规范化外部诊断；输入文本；返回有界并隐藏常见认证值的文本；不抛异常。 */
export function diagnostic(text: string): string {
  return text.replace(/\b(?:sk-|xai-)[A-Za-z0-9_-]{16,}/g, "[已隐藏]")
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+/gi, "Bearer [已隐藏]").slice(-8192);
}

/** 核对原生命令请求与父对话指定的脚本；输入未知请求和预期命令，未指定时不匹配；返回是否逐字一致；不抛约定异常。 */
export function matchesScriptCommand(rawInput: unknown, expected: string | undefined): boolean {
  const input = record(rawInput);
  const command = input?.["CommandLine"] ?? input?.["commandLine"] ?? input?.["command"];
  return typeof command === "string" && !!expected && command === expected;
}

/** 从未知对象读取字符串字段；输入对象和键；返回字符串或空值；不抛异常。 */
export function field(value: unknown, key: string): string | null {
  const result = record(value)?.[key];
  return typeof result === "string" ? result : null;
}

/** 终止当前拥有的进程树；输入仍持有句柄的子进程；返回是否核实退出；不会根据磁盘 PID 猜测进程。 */
export async function stopProcess(child: ChildProcessWithoutNullStreams): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) {return true;}
  const closed = new Promise<boolean>(resolve => {
    const timeout = setTimeout(() => resolve(false), 4000);
    child.once("close", () => { clearTimeout(timeout); resolve(true); });
  });
  if (!child.pid) {return true;}
  if (process.platform === "win32") {
    const killer = spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    killer.on("error", () => { child.kill(); });
  } else {
    try { process.kill(-child.pid, "SIGTERM"); } catch { child.kill(); }
  }
  return closed;
}

/** 没有可交给父任务的句柄且无法核实子进程停止，必须保留未知状态。 */
export class UnconfirmedStopError extends Error {}

/** 回收启动中失败的 ACP 进程。已确认退出时抛原错误，否则抛 UnconfirmedStopError。 */
export async function abortSetup(child: ChildProcessWithoutNullStreams, error: unknown): Promise<never> {
  if (!await stopProcess(child).catch(() => false)) {throw new UnconfirmedStopError("无法核实子进程已停止，禁止重新派发。");}
  throw error;
}

/** 读取工具元数据命令；输入原生入口/argv/工作目录；返回 stdout；超时/非零退出时抛不含输出的 Error。 */
export async function metadata(command: string, args: string[], cwd?: string, launcher: Launcher = launch, env?: NodeJS.ProcessEnv, input?: string): Promise<string> {
  const child = launcher(command, args, { cwd, env, windowsHide: true, detached: true });
  let output = "";
  let overflow = false;
  child.stdout.on("data", (chunk: Buffer) => {
    if (output.length + chunk.length > 2 * 1024 * 1024) { overflow = true; void stopProcess(child); }
    else {output += chunk.toString("utf8");}
  });
  child.stderr.resume();
  child.stdin.on("error", () => { /* close/error reports the outcome */ });
  child.stdin.end(input);
  const timer = setTimeout(() => { void stopProcess(child); }, 15000);
  try {
    return await new Promise<string>((resolve, reject) => {
      child.once("error", () => reject(new Error("工具入口无法启动。")));
      child.once("close", code => code === 0 && !overflow ? resolve(output) : reject(new Error("工具能力检查失败或超时。")));
    });
  } finally { clearTimeout(timer); }
}

export interface JsonProgress {
  /** 当前完整结果和已确认终态。 */ text: string; terminal: WorkerResult | null;
}

interface JsonWorkerRuntime {
  cwd: string;
  env: NodeJS.ProcessEnv;
  startMarker: string;
  stop(child: ChildProcessWithoutNullStreams): Promise<boolean>;
}

/** 驱动 CLI JSONL；输入调用/argv/解码器/事件回调；返回拥有进程的句柄；启动错误抛出，协议失败成为结果。 */
export async function jsonWorker(request: Pick<WorkerRequest, "profile" | "isStopped" | "onPhase"> & { task: { project: { root: string } }; run: Pick<WorkerRequest["run"], "id" | "prompt"> }, args: string[], decode: (value: unknown, state: JsonProgress) => void, launcher: Launcher, runtime?: JsonWorkerRuntime): Promise<WorkerHandle> {
  await checkExecutable(request.profile.command);
  if (request.isStopped?.()) {throw new Error("任务已停止，未启动工具。");}
  const child = launcher(request.profile.command, args, {
    cwd: runtime?.cwd ?? request.task.project.root, windowsHide: true, detached: true,
    env: { ...(runtime?.env ?? process.env), CODEX_TEAM_JOB_ID: request.run.id, ...(!runtime && request.profile.codexHome ? { CODEX_HOME: request.profile.codexHome } : {}) },
  });
  if (!child.pid) {throw new Error("执行进程未启动。");}
  let cancelled = false;
  let stopping: Promise<boolean> | undefined;
  const stop = (): Promise<boolean> => stopping ??= (runtime?.stop ?? stopProcess)(child).catch(() => false);
  let buffer = "", stderr = "";
  const decoder = new StringDecoder("utf8");
  const state: JsonProgress = { text: "", terminal: null };
  let readingJson = runtime === undefined;
  const parse = (line: string): void => {
    if (!readingJson) {
      readingJson = line.trim() === runtime?.startMarker;
      return;
    }
    if (!line.trim()) {return;}
    try { const value: unknown = JSON.parse(line); decode(value, state); }
    catch { state.terminal = { state: "unknown", text: state.text, reason: "工具返回无效 JSON 事件。" }; void stop(); }
  };
  child.stdout.on("data", (chunk: Buffer) => {
    buffer += decoder.write(chunk);
    if (buffer.length > 1024 * 1024) { state.terminal = { state: "failed", text: "", reason: "工具单条输出超过限制。" }; void stop(); return; }
    let end: number;
    while ((end = buffer.indexOf("\n")) >= 0) { const line = buffer.slice(0, end); buffer = buffer.slice(end + 1); parse(line); }
  });
  child.stderr.on("data", (chunk: Buffer) => { stderr = diagnostic(stderr + chunk.toString("utf8")); });
  const done = new Promise<WorkerResult>(resolve => {
    child.once("error", () => resolve({ state: "failed", text: state.text, reason: "工具进程启动失败。" }));
    child.once("close", code => {
      buffer += decoder.end(); parse(buffer);
      if (runtime && stopping) {
        void stopping.then(stopped => resolve(stopped
          ? (cancelled ? { state: "cancelled", text: state.text, reason: "已取消並停止執行。" } : state.terminal ?? { state: "failed", text: "", reason: "Cage 呼叫已停止。" })
          : { state: "unknown", text: "", reason: "無法確認 Cage 客機的呼叫已停止。" }));
        return;
      }
      if (cancelled) { resolve({ state: "cancelled", text: state.text, reason: "已取消并停止执行进程。" }); return; }
      const terminal = state.terminal;
      if (terminal && !(terminal.state === "succeeded" && code !== 0)) { resolve(terminal); return; }
      if (runtime) { resolve({ state: "unknown", text: "", reason: "Cage 未回報可靠的完成結果。" }); return; }
      resolve({ state: code === 0 ? "unknown" : "failed", text: state.text, reason: diagnostic(stderr || "工具没有给出可靠完成结果。") });
    });
  });
  child.stdin.on("error", () => { /* 进程 close/error 给出最终结果；不重新提交 stdin。 */ });
  request.onPhase?.("submitting");
  child.stdin.end(request.run.prompt);
  return {
    pid: child.pid, done,
    async cancel(): Promise<boolean> { cancelled = true; return stop(); },
  };
}

/** 将事件送入宿主；输入回调、种类、文本；无返回；回调错误由调用方处理。 */
export function event(emit: (event: WorkerEvent) => void, kind: WorkerEvent["kind"], text: string): void {
  emit({ kind, text, time: Date.now() });
}
