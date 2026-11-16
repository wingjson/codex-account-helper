import { connect, type Socket } from "node:net";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";
import { withLock } from "../coordination";
import { configSchema, taskSchema, taskSummarySchema, runSchema, capabilitiesSchema, projectSchema, type FinalizePlanInput, type TaskSummary, type ProjectConfig, type EditableConfig, type TaskInput, type RunInput, type TaskRecord, type ToolId, type Capabilities } from "./contracts";
import { z } from "zod";
import { endpoint, localToken, responseSchema, pingSchema, runPageSchema, barrierSchema, hostBuild, type Method } from "./ipc";
import { checkExecutable } from "./adapters/process";
import type { AuthSwitchBarrier, RunPage } from "./runner";
import { startWindowsAgentHost } from "./windowsHost";

/** 扩展与 MCP 的轻客户端；断连只断连接，不终止执行宿主。 */
export class AgentClient {
  private socket: Socket | undefined;
  private connecting: Promise<boolean> | undefined;
  private token = "";
  private readonly pending = new Map<string, { resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();
  /** 输入私有目录/原生 Node/独立宿主 bundle/可选构建指纹；不启动进程；无返回。 */
  constructor(readonly directory: string, public node: string, readonly hostPath: string, private readonly expectedBuild?: string) {}

  /** 连接已存在地址；无输入；返回是否存在；权限和协议错误传播。 */
  private async attach(): Promise<boolean> {
    const token = await localToken(this.directory, false); if (!token) {return false;}
    const socket = connect(endpoint(this.directory));
    try { await new Promise<void>((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); }); }
    catch (error) { socket.destroy(); const code = (error as NodeJS.ErrnoException).code; if (code === "ENOENT" || code === "ECONNREFUSED") {return false;} throw error; }
    this.socket = socket; this.token = token;
    let buffer = ""; const decoder = new StringDecoder("utf8");
    const failed = (): void => {
      if (this.socket !== socket) {return;}
      this.socket = undefined;
      for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(new Error("本机连接中断；原任务可能仍在运行，请查询原 taskId/stepKey，不要重复创建任务。")); }
      this.pending.clear();
    };
    socket.on("close", failed); socket.on("error", failed);
    socket.on("data", (chunk: Buffer) => {
      buffer += decoder.write(chunk); if (Buffer.byteLength(buffer) > 12 * 1024 * 1024) { socket.destroy(); return; }
      let index: number;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
        try {
          const raw: unknown = JSON.parse(line); const response = responseSchema.parse(raw); const pending = this.pending.get(response.id);
          if (!pending) {continue;}
          this.pending.delete(response.id); clearTimeout(pending.timer);
          if (response.ok) {pending.resolve(response.result);} else {pending.reject(new Error(response.error ?? "本机工具调用失败。"));}
        } catch { socket.destroy(); return; }
      }
    });
    return true;
  }

  /** 向现有连接发送一次请求；输入方法/参数；返回未知协议结果；断连/超时明确失败，绝不自动重发。 */
  private exchange(method: Method, params: unknown): Promise<unknown> {
    const socket = this.socket; if (!socket || socket.destroyed) {return Promise.reject(new Error("协作连接尚未就绪。"));}
    const id = randomUUID();
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error("请求超时，执行结果不确定；请用原 taskId/stepKey 查询。")); }, 60000);
      this.pending.set(id, { resolve, reject, timer });
      socket.write(`${JSON.stringify({ id, token: this.token, method, params })}\n`, error => { if (error) { clearTimeout(timer); this.pending.delete(id); reject(new Error("请求发送失败；请查询原任务状态。")); } });
    });
  }

  /** 验证现有宿主构建；无输入；返回是否可以使用；版本不匹配且活动时抛 Error。 */
  private async matching(): Promise<boolean> {
    try {
      const info = pingSchema.parse(await this.exchange("ping", {}));
      const build = this.expectedBuild ?? hostBuild(await readFile(this.hostPath));
      if (info.build === build) {return true;}
      if (info.running) {throw new Error("旧版协作任务仍在运行，请先结束任务再启用新版宿主。");}
      await this.exchange("shutdown", {}); this.dispose(); return false;
    } catch (error) { this.dispose(); throw error; }
  }

  /** 按需连接并创建唯一宿主；输入是否允许启动；返回连接是否存在；启动/版本错误传播。 */
  private ensure(start = true): Promise<boolean> {
    if (this.connecting) {return this.connecting;}
    if (this.socket && !this.socket.destroyed) {return Promise.resolve(true);}
    const work = (async (): Promise<boolean> => {
      if (await this.attach()) { if (await this.matching()) {return true;} }
      if (!start) {return false;}
      return withLock(this.directory, "agent-host-start", async () => {
        if (await this.attach()) { if (await this.matching()) {return true;} }
        await checkExecutable(this.node); await readFile(this.hostPath);
        let error: Error | undefined;
        if (process.platform === "win32") {
          try {
            await startWindowsAgentHost(this.node, [this.hostPath, "--data", this.directory], process.cwd(),
              process.env);
          } catch (error) {
            if (await this.attach()) { if (await this.matching()) {return true;} }
            throw error;
          }
        } else {
          const child = spawn(this.node, [this.hostPath, "--data", this.directory], { windowsHide: true, detached: true, stdio: "ignore" });
          child.on("error", () => { error = new Error("独立 Node 宿主启动失败。"); }); child.unref();
        }
        const deadline = Date.now() + 15000;
        while (Date.now() < deadline) { if (error) {throw error;} if (await this.attach()) { if (await this.matching()) {return true;} } await delay(40); }
        throw new Error("独立宿主没有在 15 秒内就绪，请检查 Node 和协作数据目录。");
      });
    })().finally(() => { if (this.connecting === work) {this.connecting = undefined;} });
    this.connecting = work; return work;
  }
  /** 确保宿主并请求一次；输入方法/参数；返回响应；失败不重放请求。 */
  async request(method: Method, params: unknown): Promise<unknown> { await this.ensure(); return this.exchange(method, params); }
  /** 查询连接信息；无输入；返回已验证指纹与状态；错误传播。 */
  async ping(): Promise<ReturnType<typeof pingSchema.parse>> { return pingSchema.parse(await this.request("ping", {})); }
  /** 输入项目根目录；返回配置或空值；错误传播。 */
  async getProjectConfig(root: string): Promise<ProjectConfig | null> { return configSchema.nullable().parse(await this.request("get_config", { root })); }
  /** 输入根目录/设置/旧版本；返回新配置；版本与输入错误传播。 */
  async saveProjectConfig(root: string, settings: EditableConfig, expectedRevision: number): Promise<ProjectConfig> { return configSchema.parse(await this.request("save_config", { root, settings, expectedRevision })); }
  /** 输入工具及本机入口；返回能力元数据；错误传播，认证值不回传。 */
  async capabilities(tool: ToolId, command: string): Promise<Capabilities> { return capabilitiesSchema.parse(await this.request("capabilities", { tool, command })); }
  /** 输入新任务目标/范围/验收；返回独立 taskId；错误传播。 */
  async createTask(input: TaskInput): Promise<TaskRecord> { return taskSchema.parse(await this.request("create_task", input)); }
  /** 输入明确角色调用；返回幂等 runId；错误传播。 */
  async runRole(input: RunInput): Promise<ReturnType<typeof runSchema.parse>> { return runSchema.parse(await this.request("run_role", input)); }
  /** 输入原任务/最新规划审查 ID、最终方案及意见处理依据；返回主 Codex 已定稿的任务；状态、冲突及存储错误传播，不启动 worker。 */
  async finalizePlan(input: FinalizePlanInput): Promise<TaskRecord> { return taskSchema.parse(await this.request("finalize_plan", input)); }
  /** 输入任务/运行/游标/等待；返回有界增量；错误传播。 */
  async getRun(taskId: string, runId: string, cursor = 0, waitMs = 0): Promise<RunPage> { return runPageSchema.parse(await this.request("get_run", { taskId, runId, cursor, waitMs })); }
  /** 输入项目根目录；返回任务列表；错误传播。 */
  async listTasks(root: string): Promise<TaskSummary[]> { return taskSummarySchema.array().parse(await this.request("list_tasks", { root })); }
  /** 发现多项目工作区中已保存的配置目录；无输入；返回身份/启用状态；错误传播。 */
  async listProjects(): Promise<{project:{id:string;root:string};enabled:boolean}[]> { return z.array(z.object({project:projectSchema,enabled:z.boolean()}).strict()).parse(await this.request("list_projects", {})); }
  /** 输入明确任务 ID；返回取消状态；无法确认停止时抛 Error。 */
  async cancelTask(taskId: string): Promise<TaskRecord> { return taskSchema.parse(await this.request("cancel_task", { taskId })); }
  /** 用户显式核实原运行，不按 PID 猜测；输入原任务/运行 ID；返回未完成记录；停止失败时传播。 */
  async reconcileUnknown(taskId:string,runId:string):Promise<TaskRecord> {return taskSchema.parse(await this.request("reconcile_unknown",{taskId,runId}));}
  /** 检查现有宿主中的 Codex 调用；输入 home；返回屏障或无宿主时空值；不额外启动服务。 */
  async prepareCodexAuthSwitch(codexHome: string): Promise<AuthSwitchBarrier | null> { if (!(await this.ensure(false))) {return null;} return barrierSchema.parse(await this.exchange("auth_prepare", { codexHome })); }
  /** 输入本次屏障；无返回；释放错误传播。 */
  async finishCodexAuthSwitch(barrier: AuthSwitchBarrier): Promise<void> { await this.request("auth_finish", barrier); }
  /** 关闭本客户端，任务继续；无输入/返回；不抛异常。 */
  dispose(): void { const socket = this.socket; if (socket) { socket.end(); socket.destroy(); } }
}
