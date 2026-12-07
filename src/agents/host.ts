import { createServer, type Socket } from "node:net";
import { timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { z } from "zod";
import { AgentStore } from "./store";
import { AgentRunner } from "./runner";
import { ClaudeAdapter } from "./adapters/claude";
import { ClaudeCageAdapter } from "./adapters/claudeCage";
import { CodexAdapter } from "./adapters/codex";
import { GrokAdapter } from "./adapters/grok";
import { AntigravityAdapter } from "./adapters/antigravity";
import { diagnostic } from "./adapters/process";
import { resolveCodexCommand } from "./paths";
import { finalizePlanInputSchema, runInputSchema, taskInputSchema, toolSchema, type ToolId, type WorkerAdapter } from "./contracts";
import { endpoint, localToken, requestSchema, barrierSchema, hostBuild, type Method } from "./ipc";

export interface HostOptions {
  /** 私有协作数据目录。 */ directory: string;
  /** 当前 bundle 内容指纹，防止连接旧宿主。 */ build: string;
  /** 无连接且无运行时的退出毫秒数，默认五分钟。 */ idleMs?: number;
  /** 工具适配边界，默认使用本机原生工具。 */ adapters?: Partial<Record<ToolId, WorkerAdapter>>;
}
export interface HostControl { /** 明确停止空闲宿主；活动任务时拒绝。 */ close(): Promise<void>; /** 持有的执行器。 */ runner: AgentRunner }
const rootSchema = z.object({ root: z.string().min(1) }).strict();

/** 启动唯一的本机宿主；输入目录/构建/工具边界；返回控制句柄；地址占用/存储错误抛出，不接管旧进程。 */
export async function startAgentHost(options: HostOptions): Promise<HostControl> {
  const token = await localToken(options.directory, true);
  if (!token) {throw new Error("本机连接初始化失败。");}
  const store = new AgentStore(options.directory);
  const adapters: Record<ToolId, WorkerAdapter> = { claude: new ClaudeAdapter(), "claude-cage": new ClaudeCageAdapter(), codex: new CodexAdapter(), grok: new GrokAdapter(), antigravity: new AntigravityAdapter(), ...options.adapters };
  const runner = new AgentRunner(store, adapters);
  const sockets = new Set<Socket>();
  let closed = false, lastUsed = Date.now();
  let readyResolve: () => void = () => undefined;
  const ready = new Promise<void>(resolve => { readyResolve = resolve; });
  let initializationError: unknown;
  const dispatch = async (method: Method, params: unknown): Promise<unknown> => {
    await ready;
    if (initializationError) {throw new Error("协作存储初始化失败，请查看本地记录，未启动任何新任务。");}
    switch (method) {
      case "ping": return { protocol: 1, build: options.build, pid: process.pid, running: runner.running };
      case "get_config": return store.getProjectConfig(rootSchema.parse(params).root);
      case "list_projects": return (await store.projectConfigs()).map(config => ({project:config.project,enabled:config.settings.enabled}));
      case "save_config": { const p = z.object({ root: z.string(), settings: z.unknown(), expectedRevision: z.number().int().nonnegative() }).strict().parse(params); return store.saveProjectConfig(p.root, p.settings, p.expectedRevision); }
      case "capabilities": { const p = z.object({ tool: toolSchema, command: z.string().min(1), codexHome: z.string().optional() }).strict().parse(params); const command = p.tool === "codex" ? await resolveCodexCommand(p.command) : p.command; return adapters[p.tool].probe({ command, ...(p.codexHome ? { codexHome: p.codexHome } : {}) }); }
      case "create_task": return runner.createTask(taskInputSchema.parse(params));
      case "run_role": return runner.runRole(runInputSchema.parse(params));
      case "finalize_plan": return runner.finalizePlan(finalizePlanInputSchema.parse(params));
      case "get_run": { const p = z.object({ taskId: z.string().uuid(), runId: z.string().uuid(), cursor: z.number().int().nonnegative().default(0), waitMs: z.number().int().min(0).max(20000).default(0) }).strict().parse(params); return runner.getRun(p.taskId, p.runId, p.cursor, p.waitMs); }
      case "list_tasks": return runner.listTasks(rootSchema.parse(params).root);
      case "cancel_task": return runner.cancelTask(z.object({ taskId: z.string().uuid() }).strict().parse(params).taskId);
      case "reconcile_unknown": { const p=z.object({taskId:z.string().uuid(),runId:z.string().uuid()}).strict().parse(params);return runner.reconcileUnknown(p.taskId,p.runId); }
      case "close_task": { const p = z.object({ taskId: z.string().uuid(), status: z.enum(["succeeded", "incomplete"]), evidence: z.array(z.unknown()), reviewNotes: z.string().optional() }).strict().parse(params); return runner.closeTask({ ...p, evidence: p.evidence.map(row => z.object({ criterionId: z.string(), status: z.enum(["passed", "failed", "not_run"]), evidence: z.string() }).strict().parse(row)) }); }
      case "auth_prepare": return runner.prepareCodexAuthSwitch(z.object({ codexHome: z.string().min(1) }).strict().parse(params).codexHome);
      case "auth_finish": runner.finishCodexAuthSwitch(barrierSchema.parse(params)); return { released: true };
      case "shutdown": if (runner.running) {throw new Error("仍有执行任务，不能停止宿主。");} setImmediate(() => { void control.close(); }); return { stopped: true };
    }
  };
  const server = createServer(socket => {
    sockets.add(socket); lastUsed = Date.now();
    let buffer = "", inFlight = 0;
    const decoder = new StringDecoder("utf8");
    socket.on("error", () => undefined);
    socket.on("close", () => { sockets.delete(socket); lastUsed = Date.now(); });
    socket.on("data", (chunk: Buffer) => {
      buffer += decoder.write(chunk);
      if (Buffer.byteLength(buffer) > 1024 * 1024) { socket.destroy(); return; }
      let index: number;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
        if (++inFlight > 16) { socket.destroy(); return; }
        void (async () => {
          let id: string | null = null;
          try {
            const raw: unknown = JSON.parse(line); const request = requestSchema.parse(raw); id = request.id;
            if (!timingSafeEqual(Buffer.from(request.token), Buffer.from(token))) {throw new Error("本机连接未授权。");}
            const result = await dispatch(request.method, request.params);
            if (!socket.destroyed) {socket.write(`${JSON.stringify({ id, ok: true, result })}\n`);}
          } catch (error) {
            if (id && !socket.destroyed) {socket.write(`${JSON.stringify({ id, ok: false, error: diagnostic(error instanceof Error ? error.message : String(error)) })}\n`);}
            else {socket.destroy();}
          } finally { inFlight--; lastUsed = Date.now(); }
        })();
      }
    });
  });
  // 先绑定唯一地址，之后才恢复任务；第二个进程不得把第一个进程的 running 记录改成 unknown。
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(endpoint(options.directory), () => { server.off("error", reject); resolve(); }); });
  const idle = setInterval(() => { if (!closed && sockets.size === 0 && !runner.running && Date.now() - lastUsed >= (options.idleMs ?? 300000)) {void control.close();} }, Math.min(options.idleMs ?? 300000, 1000));
  idle.unref();
  const control: HostControl = {
    runner,
    async close(): Promise<void> {
      if (closed) {return;}
      if (runner.running) {throw new Error("活动任务尚未停止。");}
      closed = true; clearInterval(idle); for (const socket of sockets) {socket.destroy();}
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    },
  };
  try { await runner.initialize(); readyResolve(); return control; }
  catch (error) { initializationError = error; readyResolve(); await control.close(); throw error; }
}

/** 独立 Node 入口；只接受私有目录参数；完成保持宿主；启动错误传播。 */
async function main(): Promise<void> {
  const index = process.argv.indexOf("--data"); const directory = process.argv[index + 1];
  if (index < 0 || !directory) {throw new Error("缺少协作数据目录。");}
  const entry = process.argv[1]; if (!entry) {throw new Error("缺少宿主入口。");}
  const build = hostBuild(await readFile(entry));
  await startAgentHost({ directory: resolve(directory), build });
}
if (require.main === module) {void main().catch(error => { process.stderr.write(`${diagnostic(String(error))}\n`); process.exitCode = 1; });}
