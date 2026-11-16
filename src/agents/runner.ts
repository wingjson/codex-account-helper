import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { AgentStore, resolveProject } from "./store";
import { artifactId, captureSnapshot } from "./artifacts";
import { evidenceSchema, finalizePlanInputSchema, reviewSchema, runInputSchema, runSchema, taskInputSchema, summarizeTask, type FinalizePlanInput, type TaskSummary, type RunInput, type RunRecord, type TaskInput, type TaskRecord, type ToolId, type ToolProfile, type WorkerAdapter, type WorkerEvent, type WorkerHandle, type WorkerResult } from "./contracts";
import { diagnostic } from "./adapters/process";
import { stopWorkerJob } from "./reconcile";
import { resolveCodexCommand } from "./paths";

export interface RunPage {
  /** 单次调用元数据，不回传完整 prompt/历史事件。 */ run: Omit<RunRecord, "events" | "prompt">;
  /** 从 cursor 开始的有界增量事件及下一游标。 */ events: WorkerEvent[]; cursor: number;
}
export interface AuthSwitchBarrier { /** 本次屏障所有权与规范化 home。 */ id: string; home: string }
const closeSchema = z.object({ taskId: z.string().uuid(), status: z.enum(["succeeded", "incomplete"]), evidence: z.array(evidenceSchema), reviewNotes: z.string().max(8000).optional() }).strict();
type CloseInput = z.infer<typeof closeSchema>;

/** 把目录变为当前平台稳定比较键；输入绝对目录；返回键；不读取认证。 */
function homeKey(home: string): string { const path = resolve(home); return process.platform === "win32" ? path.toLowerCase() : path; }
/** 判断调用仍可能写入；输入记录；返回是否占用；不抛异常。 */
function pending(run: RunRecord): boolean { return ["queued", "running", "unknown"].includes(run.state); }
/** 判断最近两次有效审查是否对同一产物给出相同阻塞；输入任务；返回是否应停止；不抛异常。 */
function repeatedBlock(task:TaskRecord):boolean {
  const [current,older]=task.runs.filter(run=>run.role==="reviewer"&&run.state==="succeeded").slice(-2).reverse();
  if (!current || !older || !current.findings.some(finding=>finding.severity==="blocking")) {return false;}
  const artifact=task.runs.find(run=>run.id===current.afterRunId)?.artifactId;
  return !!artifact && artifact===task.runs.find(run=>run.id===older.afterRunId)?.artifactId && JSON.stringify(current.findings)===JSON.stringify(older.findings);
}

/** 独立宿主持有的任务执行器；只执行明确工具调用，不后台决定下一角色。 */
export class AgentRunner {
  private queue: Promise<void> = Promise.resolve();
  private readonly cache = new Map<string, TaskRecord>();
  private readonly history = new Map<string, TaskSummary>();
  private readonly handles = new Map<string, WorkerHandle>();
  private readonly work = new Map<string, Promise<void>>();
  private readonly stops = new Map<string, string>();
  private readonly changes = new EventEmitter();
  private readonly barriers = new Map<string, string>();
  /** 输入存储/三家适配器/时钟；无返回；不启动任务。 */
  constructor(readonly store: AgentStore, private readonly adapters: Record<ToolId, WorkerAdapter>, private readonly clock: () => number = Date.now, private readonly stopOriginalJob: (runId:string,requireExisting:boolean)=>Promise<void> = stopWorkerJob) { this.changes.setMaxListeners(0); }

  /** 串行化任务状态修改；输入异步动作；返回结果；动作错误传播且不阻断后续队列。 */
  private exclusive<T>(action: () => Promise<T>): Promise<T> {
    const next = this.queue.then(action, action);
    this.queue = next.then(() => undefined, () => undefined);
    return next;
  }
  /** 恢复持久化记录；无输入；返回 void；文件错误传播，旧运行标未知而非重发。 */
  async initialize(): Promise<void> {
    for await (const task of this.store.scanTasks()) {
      if (task.runs.some(run => ["queued", "running"].includes(run.state))) {
        for (const run of task.runs) {if (["queued", "running"].includes(run.state)) { run.state = "unknown"; run.reason = "执行宿主曾中断，需核实原工具会话，禁止自动重发。"; }}
        task.state = "blocked"; task.reason = "存在结果未知的运行，请先核实。"; await this.persist(task);
      }
      this.history.set(task.id, summarizeTask(task));
      if (task.state === "active" || task.state === "blocked" || task.runs.some(pending)) {this.cache.set(task.id, task);}
    }
  }
  /** 保存状态并通知等待者；输入任务；无返回；写入错误传播。 */
  private async persist(task: TaskRecord): Promise<void> {
    task.updatedAt = this.clock(); await this.store.saveTask(task);
    this.history.set(task.id, summarizeTask(task));
    if (!["active", "blocked"].includes(task.state) && !task.runs.some(pending)) {this.cache.delete(task.id);}
    this.changes.emit("change", task.id);
  }
  /** 读取本宿主持有的明确任务；输入 taskId；返回内部记录；不存在时抛 Error。 */
  private async task(id: string): Promise<TaskRecord> { return this.cache.get(id) ?? await this.store.task(id); }
  /** 当前是否有运行中的或正在启动的工作；无输入；返回布尔值；不抛异常。 */
  get running(): boolean { return this.work.size > 0; }
  /** 列出可续接任务；输入项目目录；返回独立记录副本；路径错误传播。 */
  async listTasks(root: string): Promise<TaskSummary[]> {
    await this.queue;
    const project = await resolveProject(root);
    return structuredClone([...this.history.values()].filter(task => task.project.id === project.id).sort((a,b) => Number(["active","blocked"].includes(b.state))-Number(["active","blocked"].includes(a.state)) || b.updatedAt-a.updatedAt).slice(0,20));
  }

  /** 建立有范围和验收的任务；输入 TaskInput；返回记录；未启用/项目占用/无效范围时抛 Error。 */
  createTask(value: TaskInput): Promise<TaskRecord> {
    const input = taskInputSchema.parse(value);
    return this.exclusive(async () => {
      const config = await this.store.getProjectConfig(input.root);
      if (!config?.settings.enabled || !config.settings.executor) {throw new Error("当前项目尚未启用协作或未选择执行者。");}
      if (input.planReview && !(config.settings.planReviewer ?? config.settings.reviewer)) {throw new Error("规划互审未配置独立审查者；请配置规划互审者或代码审查者，主 Codex 可自行规划但不能冒充独立互审。");}
      if ([...this.cache.values()].some(task => task.project.id === config.project.id && (task.state === "active" || task.state === "blocked" || task.runs.some(pending)))) {throw new Error("本项目已有活动协作任务，请续接或明确结束原任务；不同 worktree 可独立执行。");}
      const task: TaskRecord = { schemaVersion: 1, id: randomUUID(), project: config.project, state: "active", goal: input.goal, scope: input.scope, criteria: input.criteria, ...(input.planReview === undefined ? {} : { planReview: input.planReview }), createdAt: this.clock(), updatedAt: this.clock(), limits: structuredClone(config.settings.limits), baseline: await captureSnapshot(config.project.root, input.scope), runs: [], evidence: [], reason: "" };
      await this.persist(task); this.cache.set(task.id, task); return structuredClone(task);
    });
  }

  /** 幂等提交一个配置角色；输入明确 task/step/角色/版本；返回 queued 记录；冲突、权限和预算错误抛出。 */
  runRole(value: RunInput): Promise<RunRecord> {
    const input = runInputSchema.parse(value);
    return this.exclusive(async () => {
      const task = structuredClone(await this.task(input.taskId));
      const hash = createHash("sha256").update(JSON.stringify(input)).digest("hex");
      const previous = task.runs.find(run => run.stepKey === input.stepKey);
      if (previous) { if (previous.requestHash !== hash) {throw new Error("重复 stepKey 的内容冲突，未启动新运行。");} return structuredClone(previous); }
      if (task.runs.some(run => run.state === "unknown")) {throw new Error("存在结果未知的运行，必须先核实，不能重复写入。");}
      if (task.runs.some(pending)) {throw new Error("此任务仍有执行或审查进行中。");}
      if (task.state !== "active" && task.state !== "blocked") {throw new Error("任务已经结束。");}
      if (repeatedBlock(task)) {throw new Error("相同产物重复出现相同阻塞意见，已停止返工，请汇报现状。");}
      if (input.role === "planReviewer") {
        if (!task.planReview) {throw new Error("本任务未开启规划互审，请沿用原任务流程。");}
        if (task.runs.some(run => run.role === "executor")) {throw new Error("执行已经开始，规划记录已冻结。");}
        const interrupted = [...task.runs].reverse().find(run => run.role === "planReviewer");
        if (interrupted?.authPaused && input.resumeRunId !== interrupted.id) {throw new Error("规划互审因切号暂停，必须按原运行 ID 精确续接，不能替换成新草案。");}
        if (task.runs.filter(run => run.role === "planReviewer" && !run.authPaused).length >= 2) {throw new Error("规划互审最多两轮，已达到上限；请由主 Codex 汇报并定稿。");}
      }
      const config = await this.store.getProjectConfig(task.project.root);
      if (!config?.settings.enabled || config.revision !== input.expectedRevision) {throw new Error("项目未启用或配置已变化，请重新读取配置。");}
      const binding = input.role === "planReviewer" ? config.settings.planReviewer ?? config.settings.reviewer : config.settings[input.role];
      if (!binding) {throw new Error("该角色尚未配置；主 Codex 可以直接处理。");}
      const configuredCommand = config.settings.tools[binding.tool];
      if (!configuredCommand) {throw new Error("所选工具缺少可执行路径，请在助手中配置。");}
      const command = binding.tool === "codex" ? await resolveCodexCommand(configuredCommand) : configuredCommand;
      const home = homeKey(process.env["CODEX_HOME"] ?? join(homedir(), ".codex"));
      if (binding.tool === "codex" && this.barriers.has(home)) {throw new Error("正在切换 Codex 账号，暂不接受新 Codex 调用。");}
      const count = task.runs.filter(run => run.role === "executor" && !run.authPaused).length;
      if (input.role === "executor" && task.planReview) {
        const latest = [...task.runs].reverse().find(run => run.role === "planReviewer");
        if (latest?.state !== "succeeded" || task.planApproval?.reviewRunId !== latest.id) {throw new Error("最新规划互审尚未成功完成并由主 Codex 定稿，不能启动执行。");}
      }
      if (input.role === "executor" && count >= task.limits.reworks + 1) {throw new Error("已达到本任务返工上限，请汇报现状，不能继续自动尝试。");}
      const elapsed = task.runs.reduce((sum, run) => sum + Math.max(0, (run.endedAt ?? this.clock()) - run.startedAt), 0);
      if (task.limits.taskMinutes > 0 && elapsed >= task.limits.taskMinutes * 60000) {throw new Error("已达到任务累计时间上限。");}
      if (input.role === "reviewer") {
        const produced = task.runs.find(run => run.id === input.afterRunId && run.role === "executor" && run.state === "succeeded");
        if (!produced?.artifactId) {throw new Error("审查必须引用本任务已完成的执行产物。");}
        if (task.runs.some(run => run.role === "reviewer" && run.afterRunId === produced.id && !run.authPaused)) {throw new Error("该执行产物已经审查，不能换 stepKey 反复审查。");}
        if (artifactId(await captureSnapshot(task.project.root, task.scope)) !== produced.artifactId) {throw new Error("执行产物已有变化，不能使用过期产物发起审查。");}
      }
      let resumeSession: string | null = null;
      if (input.resumeRunId) {
        const resume = task.runs.find(run => run.id === input.resumeRunId);
        if (resume?.binding.tool !== binding.tool || resume.binding.model !== binding.model || resume.role !== input.role) {throw new Error("续接必须使用同一任务、角色、工具、模型的明确会话 ID。");}
        if (resume.sessionId) {resumeSession = resume.sessionId;}
        else if (input.role !== "planReviewer" || !resume.authPaused || resume.binding.effort !== binding.effort || this.prompt(task, input, binding.instructions) !== resume.prompt) {throw new Error("没有可恢复会话；仅允许按原运行 ID、模型和原草案重启已核实暂停的只读规划互审。");}
        // 切号可能发生在 session 通知前；宿主已核实停止的只读原草案可重启，写入角色仍必须有会话 ID。
      }
      const prompt = this.prompt(task, input, binding.instructions);
      if (!runSchema.shape.prompt.safeParse(prompt).success) {throw new Error("协作交接提示过长，请缩短本次 prompt；定稿方案会自动带入，无需重复粘贴。");}
      const run: RunRecord = { id: randomUUID(), taskId: task.id, stepKey: input.stepKey, role: input.role, state: "queued", binding: structuredClone(binding), configRevision: config.revision, requestHash: hash, prompt, afterRunId: input.afterRunId ?? null, resumeRunId: input.resumeRunId ?? null, sessionId: null, actualModel: null, pid: null, command, codexHome: binding.tool === "codex" ? home : null, authPaused: false, startedAt: this.clock(), endedAt: null, result: "", reason: "", artifactId: null, snapshot: null, findings: [], events: [] };
      if (input.role === "planReviewer") {delete task.planApproval;}
      task.runs.push(run); task.state = "active"; task.reason = ""; await this.persist(task); this.cache.set(task.id, task);
      const remaining = Math.min(task.limits.runMinutes > 0 ? task.limits.runMinutes * 60000 : Infinity, task.limits.taskMinutes > 0 ? task.limits.taskMinutes * 60000 - elapsed : Infinity);
      const operation = this.execute(task, run, { command, ...(binding.tool === "codex" ? { codexHome: home } : {}) }, resumeSession, Number.isFinite(remaining) ? remaining : null);
      this.work.set(run.id, operation);
      void operation.finally(() => { this.work.delete(run.id); }).catch(() => undefined);
      return structuredClone(run);
    });
  }

  /** 记录主 Codex 对最新规划互审的定稿；输入原任务/审查 ID、最终方案和意见依据；返回持久化任务副本，不启动 worker；未完成、过期、冲突、冻结或状态不可靠时抛 Error，输入和存储错误传播。 */
  async finalizePlan(value: FinalizePlanInput): Promise<TaskRecord> {
    const input = finalizePlanInputSchema.parse(value);
    return this.exclusive(async () => {
      const task = structuredClone(await this.task(input.taskId));
      if (!task.planReview) {throw new Error("本任务未开启规划互审，不能补写定稿记录。");}
      if (task.runs.some(run => run.state === "unknown")) {throw new Error("存在结果未知的运行，必须先核实，不能定稿。");}
      if (!["active", "blocked"].includes(task.state)) {throw new Error("任务已经结束，不能改写规划定稿。");}
      const latest = [...task.runs].reverse().find(run => run.role === "planReviewer");
      if (latest?.id !== input.reviewRunId) {throw new Error("定稿必须引用本任务最新的规划互审，审查 ID 不存在、归属不符或已过期。");}
      if (latest.state !== "succeeded") {throw new Error("最新规划互审尚未成功完成，不能定稿。");}
      if (task.planApproval?.reviewRunId === input.reviewRunId && task.planApproval.finalPlan === input.finalPlan && task.planApproval.decisionNotes === input.decisionNotes) {return structuredClone(task);}
      if (task.runs.some(pending)) {throw new Error("此任务仍有执行或审查进行中，不能定稿。");}
      if (task.planApproval) {throw new Error("该规划已有定稿，提交内容冲突；不得改写原定稿记录。");}
      if (task.runs.some(run => run.role === "executor")) {throw new Error("执行已经开始，规划记录已冻结。");}
      const blockers = latest.findings.filter(finding => finding.severity === "blocking");
      // 检查可追溯性和最低解释量；意见是否有理仍由主 Codex 负责，不能把长度校验当作语义证明。
      if (blockers.length && (input.decisionNotes.length < 32 || blockers.some(finding => !input.decisionNotes.includes(finding.criterionId)))) {throw new Error("存在阻塞意见，定稿依据必须逐项引用验收 ID，并具体说明采纳或拒绝的理由及证据。");}
      const config = await this.store.getProjectConfig(task.project.root);
      if (!config?.settings.enabled || !config.settings.executor) {throw new Error("当前项目未启用执行者，不能定稿。");}
      const approval = { reviewRunId: input.reviewRunId, finalPlan: input.finalPlan, decisionNotes: input.decisionNotes, finalizedAt: this.clock() };
      // 定稿不可改写；先验证它至少能容纳最短执行交接，避免保存无法执行的方案。
      const minimumPrompt = this.prompt({ ...task, planApproval: approval }, { taskId: task.id, stepKey: "execute", role: "executor", prompt: "x", expectedRevision: config.revision }, config.settings.executor.instructions);
      if (!runSchema.shape.prompt.safeParse(minimumPrompt).success) {throw new Error("最终方案与任务上下文过长，请缩短方案或定稿依据后重试；尚未保存定稿。");}
      task.planApproval = approval;
      await this.persist(task); this.cache.set(task.id, task); return structuredClone(task);
    });
  }

  /** 为角色形成有边界交接；输入任务/调用/职责；返回提示文本；不读取完整对话历史。 */
  private prompt(task: TaskRecord, input: RunInput, instructions: string): string {
    const review = input.role !== "executor" ? '\nReturn ONLY JSON: {"findings":[{"criterionId":"existing criterion ID","severity":"blocking or suggestion","description":"specific defect","evidence":"file/line, draft passage or test evidence"}]}. Return {"findings":[]} when no defect blocks acceptance. Do not invent extra requirements. Do not write files or run modifying commands. Use read tools; Codex may use read-only inspection commands inside its read-only sandbox. Do not delegate, commit, push, publish, or access credentials.' : "\nImplement within scope; preserve existing user changes. Report changed files, commands actually run and results, and any unmet criteria. Do not delegate, commit, push, publish, or access credentials.";
    const planning = input.role === "planReviewer" ? "\nReview the parent Codex draft only. Check current requirement evidence, existing capabilities and dependencies, module ownership, and the smallest complete solution. Identify necessary cross-module effects and how to verify them. Advise only; the parent Codex decides which findings to adopt or reject and explicitly finalizes the plan before execution." : "";
    // Scope 是提示中的业务边界，不是文件系统写入白名单；只读权限由原生工具控制。
    const approved = input.role === "executor" && task.planReview ? `\nParent Codex final plan:\n${task.planApproval?.finalPlan}\nParent decision notes:\n${task.planApproval?.decisionNotes}` : "";
    return `You are a delegated ${input.role}; the parent Codex remains responsible for planning and final acceptance.\nGoal: ${task.goal}\nScope: ${JSON.stringify(task.scope)}\nAcceptance: ${JSON.stringify(task.criteria)}\nRole instructions: ${instructions}\nTask instructions: ${input.prompt}${approved}${planning}${review}`;
  }

  /** 启动并跟踪一次工具；输入内部任务/调用/路径/会话/剩余毫秒（null 不限时）；返回完成 Promise；错误转为记录，不自动重发。 */
  private async execute(task: TaskRecord, run: RunRecord, profile: ToolProfile, resumeSession: string | null, milliseconds: number | null): Promise<void> {
    let handle: WorkerHandle | undefined;
    let bytes = 0;
    const stop = async (reason: string): Promise<void> => {
      this.stops.set(run.id, reason);
      if (handle && !(await handle.cancel())) {await this.finish(task, run, { state: "unknown", text: "", reason: "无法核实子进程已停止，禁止重新派发。" });}
    };
    const timer = milliseconds === null ? undefined : setTimeout(() => { void stop("运行时间达到上限。").catch(() => undefined); }, milliseconds);
    const emit = (value: WorkerEvent): void => {
      if (run.endedAt !== null) {return;}
      bytes += Buffer.byteLength(JSON.stringify(value));
      if (bytes > 10 * 1024 * 1024) { void stop("运行事件超过 10 MiB 上限。").catch(() => undefined); return; }
      // 每页以完整事件为游标；先分片，保证首条大文本也不会突破响应上限。
      for (let offset = 0; offset < value.text.length; offset += 8000) {run.events.push({ ...value, text: value.text.slice(offset, offset + 8000) });}
      if (!value.text) {run.events.push(value);}
      if (value.kind === "session") {run.sessionId = value.text;}
      if (value.kind === "model") {run.actualModel = value.text;}
      this.changes.emit("change", task.id);
      if (value.kind === "session") {void this.exclusive(() => this.persist(task)).catch(() => { this.stops.set(run.id, "无法保存运行身份，已停止。"); if (handle) {void handle.cancel();} });}
    };
    try {
      if (this.stops.has(run.id)) { await this.finish(task, run, { state: "cancelled", text: "", reason: this.stops.get(run.id) ?? "已取消。" }); return; }
      handle = await this.adapters[run.binding.tool].start({ task: structuredClone(task), run: structuredClone(run), profile, resumeSession }, emit);
      this.handles.set(run.id, handle); run.pid = handle.pid; run.state = "running";
      await this.exclusive(() => this.persist(task));
      if (this.stops.has(run.id)) { const stopped = await handle.cancel(); if (!stopped) { await this.finish(task, run, { state: "unknown", text: "", reason: "无法核实子进程已停止。" }); return; } }
      const result = await handle.done;
      if (this.stops.has(run.id) && result.state !== "unknown") { result.state = this.stops.get(run.id) === "用户取消任务。" || run.authPaused ? "cancelled" : "failed"; result.reason = this.stops.get(run.id) ?? result.reason; }
      await this.finish(task, run, result);
    } catch (error) {
      const stopped = !handle || await handle.cancel();
      await this.finish(task, run, { state: stopped ? "failed" : "unknown", text: "", reason: diagnostic(error instanceof Error ? error.message : String(error)) });
    } finally { clearTimeout(timer); this.handles.delete(run.id); this.stops.delete(run.id); }
  }

  /** 固化协议结果、产物与审查；输入内部对象/结果；无返回；文件错误传播且保留阻塞状态。 */
  private finish(task: TaskRecord, run: RunRecord, result: WorkerResult): Promise<void> {
    return this.exclusive(async () => {
      run.state = result.state; run.endedAt = this.clock(); run.reason = result.reason;
      const output = Buffer.from(result.text);
      run.result = output.subarray(0, 65536).toString("utf8");
      if (output.length > 65536) { run.state = "failed"; run.reason = "结果超过 64 KiB 上限，请缩小输出范围。"; }
      if (run.state === "succeeded") {
        if (run.role === "executor") { run.snapshot = await captureSnapshot(task.project.root, task.scope); run.artifactId = artifactId(run.snapshot); }
        else {
          try {
            const parsed: unknown = JSON.parse(run.result.trim().replace(/^```(?:json)?\s*/, "").replace(/\s*```$/, ""));
            run.findings = reviewSchema.parse(parsed).findings;
            if (run.findings.some(finding => !task.criteria.some(criterion => criterion.id === finding.criterionId))) {throw new Error("审查引用了不存在的验收条件。");}
            if (repeatedBlock(task)) { task.state = "blocked"; task.reason = "相同产物重复出现相同阻塞意见，已停止返工。"; }
          } catch (error) { run.state = "failed"; run.reason = `审查结果无效：${diagnostic(String(error))}`; }
        }
      }
      if (run.state !== "succeeded" && task.state !== "cancelled") { task.state = "blocked"; task.reason = run.reason || "调用未完成，等待主 Codex 或用户处理。"; }
      await this.persist(task);
    });
  }

  /** 查询明确归属的增量运行；输入任务/运行/游标/最多等待毫秒；返回有界副本；不存在/越界时抛 Error。 */
  async getRun(taskId: string, runId: string, cursor = 0, waitMs = 0): Promise<RunPage> {
    await this.queue;
    const task = await this.task(taskId); const run = task.runs.find(row => row.id === runId);
    if (!run) {throw new Error("运行不存在或不属于这个任务。");}
    if (!Number.isInteger(cursor) || cursor < 0 || cursor > run.events.length || waitMs < 0 || waitMs > 20000) {throw new Error("查询游标或等待时间无效。");}
    if (waitMs && ["queued", "running"].includes(run.state) && run.events.length === cursor) {await new Promise<void>(resolve => {
      const changed = (id: string): void => { if (id === taskId) { clearTimeout(timer); this.changes.off("change", changed); resolve(); } };
      const timer = setTimeout(() => { this.changes.off("change", changed); resolve(); }, waitMs);
      this.changes.on("change", changed);
    });}
    const events: WorkerEvent[] = []; let bytes = 0;
    for (const value of run.events.slice(cursor)) { if (bytes + Buffer.byteLength(value.text) > 65536 && events.length) {break;} events.push(value); bytes += Buffer.byteLength(value.text); }
    await this.queue;
    const { events: _events, prompt: _prompt, ...meta } = run;
    return { run: structuredClone(meta), events: structuredClone(events), cursor: cursor + events.length };
  }

  /** 取消明确任务；输入 taskId；返回状态；未知旧进程或停止无法核实时拒绝释放占用。 */
  async cancelTask(taskId: string): Promise<TaskRecord> {
    const task = await this.exclusive(async () => {
      const current = await this.task(taskId);
      if (current.runs.some(run => run.state === "unknown")) {throw new Error("旧运行结果未知，不能假报取消；请先核实原工具会话。");}
      if (!["active", "blocked"].includes(current.state) && !current.runs.some(pending)) {return current;}
      current.state = "cancelled"; current.reason = "用户取消任务。";
      for (const run of current.runs.filter(pending)) {this.stops.set(run.id, "用户取消任务。");}
      await this.persist(current); return current;
    });
    for (const run of task.runs.filter(pending)) {
      const handle = this.handles.get(run.id);
      if (handle && !(await handle.cancel())) {await this.finish(task, run, {state:"unknown",text:"",reason:"不能确认子进程已停止，任务仍保留占用。"});throw new Error("不能确认子进程已停止，任务仍保留占用。");}
    }
    await Promise.all(task.runs.map(run => this.work.get(run.id)).filter((work): work is Promise<void> => work !== undefined));
    return structuredClone(task);
  }

  /** 用户显式核实未知运行：按原 Job UUID 停止后保留未完成结论；输入任务/运行 ID；返回任务；身份不符或停止无法核实时抛 Error。 */
  async reconcileUnknown(taskId:string,runId:string):Promise<TaskRecord> {
    const task=await this.task(taskId), run=task.runs.find(row=>row.id===runId);
    if (run?.state!=="unknown") {throw new Error("只能核实此任务中明确的未知运行。");}
    await this.stopOriginalJob(run.id,this.work.has(run.id));
    await this.work.get(run.id);
    return this.exclusive(async()=>{
      run.state="cancelled";run.endedAt=this.clock();run.reason="用户显式核实：原运行 Job 已停止；原需求未完成，未自动重跑。";
      if (!task.runs.some(pending)) {
        task.state="incomplete";task.reason=run.reason;
        task.evidence=task.criteria.map(criterion=>({criterionId:criterion.id,status:"not_run",evidence:"宿主中断后已按原运行标识核实停止，需求验收未完成。"}));
      }
      await this.persist(task);return structuredClone(task);
    });
  }

  /** 记录主 Codex 的逐项验收结论；输入任务/状态/证据；返回关闭记录；缺证据或运行未停止时拒绝关闭。 */
  closeTask(value: CloseInput): Promise<TaskRecord> {
    const input = closeSchema.parse(value);
    return this.exclusive(async () => {
      const task = await this.task(input.taskId);
      if (!["active", "blocked"].includes(task.state)) {
        if (task.state === input.status && JSON.stringify(task.evidence) === JSON.stringify(input.evidence)) {return structuredClone(task);}
        throw new Error("已结束任务的验收记录不能改写。");
      }
      if (task.runs.some(pending)) {throw new Error("运行尚未核实结束，不能关闭任务。");}
      const ids = new Set(input.evidence.map(row => row.criterionId));
      if (ids.size !== input.evidence.length || input.evidence.some(row => !task.criteria.some(c => c.id === row.criterionId)) || task.criteria.some(c => !ids.has(c.id))) {throw new Error("每项验收条件都需要唯一的证据或未执行原因。");}
      if (input.status === "succeeded" && input.evidence.some(row => row.status !== "passed")) {throw new Error("存在失败或未执行的验收，不能标记通过。");}
      if (input.status === "succeeded") {
        const produced = [...task.runs].reverse().find(run => run.role === "executor");
        if (produced?.state !== "succeeded" || !produced.artifactId) {throw new Error("执行产物尚未可靠完成，不能标记通过。");}
        if (artifactId(await captureSnapshot(task.project.root, task.scope)) !== produced.artifactId) {throw new Error("验收产物已有变化，原审查或验证不能直接复用。");}
        const config = await this.store.getProjectConfig(task.project.root);
        if (config?.settings.reviewer && !task.runs.some(run => run.role === "reviewer" && run.afterRunId === produced.id && run.state === "succeeded")) {throw new Error("已配置的独立审查尚未完成，不能跳过审查标记通过。");}
      }
      const last = [...task.runs].reverse().find(run => run.role === "reviewer");
      if (input.status === "succeeded" && last?.findings.some(f => f.severity === "blocking") && (input.reviewNotes?.trim().length ?? 0) < 16) {throw new Error("存在阻塞审查意见，主 Codex 必须记录不阻塞验收的具体证据和理由。");}
      task.state = input.status; task.evidence = input.evidence; task.reason = input.reviewNotes ?? ""; await this.persist(task); return structuredClone(task);
    });
  }

  /** 为共享 home 的账号写入建立屏障；输入 Codex home；返回屏障；未知运行/无法停止时抛错，不换认证。 */
  async prepareCodexAuthSwitch(codexHome: string): Promise<AuthSwitchBarrier> {
    const home = homeKey(codexHome), id = randomUUID();
    await this.exclusive(() => {
      if (this.barriers.has(home)) {throw new Error("另一个窗口正在协调 Codex 执行任务。");}
      this.barriers.set(home, id);
      return Promise.resolve();
    });
    try {
      for (const task of this.cache.values()) {for (const run of task.runs) {
        if (run.binding.tool !== "codex" || run.codexHome !== home || !pending(run)) {continue;}
        if (run.state === "unknown") {throw new Error("Codex 执行任务结果未知，切号前必须核实。");}
        run.authPaused = true;
        this.stops.set(run.id, "账号切换已停止当前 Codex 调用，等待主会话按明确 ID 续接。");
        const handle = this.handles.get(run.id); if (handle && !(await handle.cancel())) {throw new Error("Codex 子进程尚未停止，暂不切号。");}
        await this.work.get(run.id);
      }}
      return { id, home };
    } catch (error) { this.barriers.delete(home); throw error; }
  }
  /** 释放本次认证屏障；输入原屏障；无返回；所有权不符时抛 Error。 */
  finishCodexAuthSwitch(barrier: AuthSwitchBarrier): void {
    if (this.barriers.get(barrier.home) !== barrier.id) {throw new Error("认证切换屏障已失效。");}
    this.barriers.delete(barrier.home);
  }
}
