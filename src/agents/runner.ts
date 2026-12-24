import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { AgentStore, resolveProject } from "./store";
import { artifactId, captureSnapshot } from "./artifacts";
import { evidenceSchema, finalizePlanInputSchema, reviewSchema, runInputSchema, runSchema, taskInputSchema, summarizeTask, type FinalizePlanInput, type EditableConfig, type PlanningRole, type TaskSummary, type RunInput, type RunRecord, type TaskInput, type TaskRecord, type ToolId, type ToolProfile, type WorkerAdapter, type WorkerEvent, type WorkerHandle, type WorkerResult } from "./contracts";
import { diagnostic, preflightRetryDelays, UnconfirmedStopError } from "./adapters/process";
import { stopWorkerJob } from "./reconcile";
import { prepareCageBrief, restoreCageCriteria, restoreCageReferences, validateCageBrief } from "./cageBrief";
import { coordinatorPlanSchema, coordinatorFinalSchema, coordinatorAcceptanceSchema, coordinatorResultFormats, type RoleBinding, type WorkerRequest } from "./contracts";
import { resolveExtensionCommand } from "./paths";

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
const reviewRoles = ["reviewer", "reviewer2"] as const;

/** Select planning roles when creating a task. Preserve the original code-review fallback when neither slot is set. */
function configuredPlanningRoles(settings: EditableConfig): PlanningRole[] {
  if (settings.planReviewer2) {return settings.planReviewer ? ["planReviewer", "planReviewer2"] : ["planReviewer2"];}
  return settings.planReviewer || settings.reviewer || settings.reviewer2 ? ["planReviewer"] : [];
}

/** Return the required reviewers for this task, including records saved before the second slot existed. */
function planningRoles(task: TaskRecord): PlanningRole[] {
  return task.planReview ? task.planReviewRoles ?? ["planReviewer"] : [];
}

/** Read the latest run for each planning slot in submission order. */
function latestPlanningRuns(task: TaskRecord): RunRecord[] {
  const latest = new Map<PlanningRole, RunRecord>();
  for (const run of task.runs) {
    if (run.role === "planReviewer" || run.role === "planReviewer2") {
      latest.delete(run.role);
      latest.set(run.role, run);
    }
  }
  return [...latest.values()];
}

/** Only a confirmed terminal review without structured findings may repeat the same work. */
function interruptedReview(run: RunRecord): boolean {
  if (!["planReviewer", "planReviewer2", "reviewer", "reviewer2"].includes(run.role) ||
      !["needs_input", "failed", "cancelled"].includes(run.state) || run.endedAt === null || run.findings.length) {return false;}
  try {return !reviewSchema.safeParse(JSON.parse(run.result.trim().replace(/^```(?:json)?\s*/, "").replace(/\s*```$/, ""))).success;}
  catch {return true;}
}

/** 同一审查者在相同产物上再次指出同一阻塞问题就停止，忽略建议和证据措辞的变化。 */
function repeatedBlock(task: TaskRecord): boolean {
  return reviewRoles.some(role => {
    const [current, older] = task.runs.filter(run => run.role === role && run.state === "succeeded").slice(-2).reverse();
    if (!current || !older) {return false;}
    const artifact = task.runs.find(run => run.id === current.afterRunId)?.artifactId;
    if (!artifact || artifact !== task.runs.find(run => run.id === older.afterRunId)?.artifactId) {return false;}
    return current.findings.some(issue => issue.severity === "blocking" && older.findings.some(previous =>
      previous.severity === "blocking" && previous.criterionId === issue.criterionId && previous.description.trim() === issue.description.trim()
    ));
  });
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
      const roles = input.planReview ? configuredPlanningRoles(config.settings) : [];
      if (input.planReview && roles.length === 0) {throw new Error("规划互审未配置独立审查者；请配置规划互审者或代码审查者，总负责人 可自行规划但不能冒充独立互审。");}
      if ([...this.cache.values()].some(task => task.project.id === config.project.id && (task.state === "active" || task.state === "blocked" || task.runs.some(pending)))) {throw new Error("本项目已有活动协作任务，请续接或明确结束原任务；不同 worktree 可独立执行。");}
      const task: TaskRecord = { schemaVersion: 1, id: randomUUID(), project: config.project, state: "active", goal: input.goal, scope: input.scope, criteria: input.criteria, ...(config.settings.coordinator ? { coordinatorRequired: true } : {}), ...(input.planReview === undefined ? {} : { planReview: input.planReview }), ...(roles.length ? { planReviewRoles: roles } : {}), createdAt: this.clock(), updatedAt: this.clock(), limits: structuredClone(config.settings.limits), baseline: await captureSnapshot(config.project.root, input.scope), runs: [], evidence: [], reason: "" };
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
      if ((input.role === "executor" || input.role === "scriptExecutor") && repeatedBlock(task)) {throw new Error("相同产物重复出现相同阻塞意见，已停止返工，请汇报现状。");}
      const role = input.role;
      if ((role === "scriptExecutor") !== Boolean(input.scriptCommand)) {throw new Error("脚本执行者需要明确的脚本命令。");}
      if ((role === "coordinator") !== !!input.coordinatorStage) {throw new Error("总负责人调用需要 coordinatorStage，其余角色无需该参数。");}
      if (role === "coordinator") {
        if (!task.coordinatorRequired) {throw new Error("本任务沿用当前对话负责，请在新任务开始前选择总负责人。");}
        if (input.coordinatorStage !== "accept" && task.runs.some(run => run.role === "executor" || run.role === "scriptExecutor")) {throw new Error("执行已经开始，方案记录已冻结。");}
        if (input.coordinatorStage === "finalize") {
          const reviews = latestPlanningRuns(task);
          if (!task.planReview || reviews.at(-1)?.id !== input.afterRunId || planningRoles(task).some(required => !reviews.some(run => run.role === required && run.state === "succeeded"))) {throw new Error("总负责人定稿必须引用本任务最新且全部完成的规划互审。");}
        }
      }
      if (task.coordinatorRequired && role !== "coordinator" && !task.runs.some(run => run.role === "coordinator" && run.coordinatorStage === "plan" && run.state === "succeeded")) {throw new Error("请先完成所选总负责人的方案，再进行互审或执行。");}
      const planning = role === "planReviewer" || role === "planReviewer2";
      const lastReview = [...task.runs].reverse().find(run => run.role === role && (planning || run.afterRunId === (input.afterRunId ?? null)));
      const retry = lastReview && interruptedReview(lastReview) ? lastReview : undefined;
      // 切号暂停的代码审查可向原会话补充续接指令。重启草案或重发摘要必须逐项相同。
      const continueSession = retry?.authPaused && !planning && retry.sessionId && !retry.cagePolish;
      if (retry) {
        const original = runInputSchema.parse({ ...input, stepKey: retry.stepKey, expectedRevision: retry.configRevision, resumeRunId: retry.resumeRunId ?? undefined });
        if (input.resumeRunId !== retry.id || (!continueSession && createHash("sha256").update(JSON.stringify(original)).digest("hex") !== retry.requestHash)) {
          throw new Error("无结论的中断评审请使用原运行 ID、新 stepKey 和相同评审内容续接。");
        }
      }
      if (planning) {
        if (!task.planReview) {throw new Error("本任务未开启规划互审，请沿用原任务流程。");}
        if (task.runs.some(run => run.role === "executor" || run.role === "scriptExecutor")) {throw new Error("执行已经开始，规划记录已冻结。");}
        const required = planningRoles(task);
        const reviews = latestPlanningRuns(task);
        if (!required.includes(role)) {throw new Error("该规划审查角色不属于本任务。");}
        const interrupted = reviews.find(run => run.authPaused);
        if (required.length === 2 && (reviews.some(run => run.role === role && !run.authPaused && !interruptedReview(run)) || (role === "planReviewer2" && !reviews.some(run => run.role === "planReviewer" && run.state === "succeeded")))) {
          throw new Error("双人规划互审请先完成第一位，再调用第二位，每位审查一次。");
        }
        if (interrupted?.authPaused && input.resumeRunId !== interrupted.id) {throw new Error("规划互审因切号暂停，必须按原运行 ID 精确续接，不能替换成新草案。");}
        if (task.runs.filter(run => (run.role === "planReviewer" || run.role === "planReviewer2") && !run.authPaused && !interruptedReview(run)).length >= 2) {throw new Error("规划互审最多两轮，已达到上限；请由总负责人 汇报并定稿。");}
      }
      const config = await this.store.getProjectConfig(task.project.root);
      if (!config?.settings.enabled || config.revision !== input.expectedRevision) {throw new Error("项目未启用或配置已变化，请重新读取配置。");}
      const current = role === "planReviewer" && planningRoles(task).length === 1 && !config.settings.planReviewer2
        ? config.settings.planReviewer ?? config.settings.reviewer ?? config.settings.reviewer2 : config.settings[role];
      if (!current) {throw new Error("该角色尚未配置；总负责人 可以直接处理。");}
      // 只读评审沿用原模型、强度和指令。工具授权、路径和切号屏障始终按当前配置校验。
      const binding = retry?.binding ?? current;
      if (binding.tool !== current.tool) {throw new Error("该评审角色已改用其他工具，不能跨工具续接原评审。");}
      const configuredCommand = config.settings.tools[binding.tool];
      if (!configuredCommand) {throw new Error("所选工具缺少可执行路径，请在助手中配置。");}
      const command = await resolveExtensionCommand(binding.tool, configuredCommand);
      const home = homeKey(process.env["CODEX_HOME"] ?? join(homedir(), ".codex"));
      if (binding.tool === "codex" && this.barriers.has(home)) {throw new Error("正在切换 Codex 账号，暂不接受新 Codex 调用。");}
      if ((input.role === "executor" || input.role === "scriptExecutor") && task.planReview) {
        const latest = latestPlanningRuns(task).at(-1);
        if (latest?.state !== "succeeded" || task.planApproval?.reviewRunId !== latest.id) {throw new Error("最新规划互审尚未成功完成并由总负责人 定稿，不能启动执行。");}
      }
      if (role === "executor") {
        // 返工次数按下一次执行时的项目设置判断，两个时限始终沿用任务创建时的值。
        const { runMinutes, taskMinutes } = task.limits;
        task.limits = { ...config.settings.limits, runMinutes, taskMinutes };
        const count = task.runs.filter(run => run.role === "executor" && !run.authPaused && !run.executionNotStarted).length;
        if (!task.limits.unlimitedReworks && count > task.limits.reworks) {
          throw new Error(`已达到本任务返工上限（已返工 ${count - 1} 轮，上限 ${task.limits.reworks} 轮）。请汇报进度。用户调高上限或勾选不限返工次数后，可用最新配置继续原任务。`);
        }
      }
      const elapsed = task.runs.reduce((sum, run) => sum + Math.max(0, (run.endedAt ?? this.clock()) - run.startedAt), 0);
      if (task.limits.taskMinutes > 0 && elapsed >= task.limits.taskMinutes * 60000) {throw new Error("已达到任务累计时间上限。");}
      if (input.role === "reviewer" || input.role === "reviewer2" || input.coordinatorStage === "accept") {
        const produced = task.runs.find(run => run.id === input.afterRunId && run.role === "executor" && run.state === "succeeded");
        if (!produced?.artifactId) {throw new Error("审查必须引用本任务已完成的执行产物。");}
        if (input.role !== "coordinator" && task.runs.some(run => run.role === input.role && run.afterRunId === produced.id && !run.authPaused && !interruptedReview(run))) {throw new Error("该执行产物已经审查，不能换 stepKey 反复审查。");}
        if (artifactId(await captureSnapshot(task.project.root, task.scope)) !== produced.artifactId) {throw new Error("执行产物已有变化，不能使用过期产物发起审查。");}
      }
      let resumeSession: string | null = null;
      if (input.resumeRunId) {
        const resume = task.runs.find(run => run.id === input.resumeRunId);
        if (resume?.binding.tool !== binding.tool || resume.binding.model !== binding.model || resume.role !== input.role) {throw new Error("续接必须使用同一任务、角色、工具、模型的明确会话 ID。");}
        if (retry) {
          resumeSession = binding.tool === "claude-cage" ? null : resume.sessionId;
        } else if (resume.sessionId) {resumeSession = resume.sessionId;}
        else {throw new Error("没有可恢复会话；仅允许重启已核实中断且无结论的原只读评审。");}
      }
      const prompt = binding.tool === "claude-cage" ? prepareCageBrief(task, retry ? { ...input, resumeRunId: undefined } : input)
        : retry && !continueSession ? retry.prompt : this.prompt(task, input, binding.instructions, Boolean(config.settings.scriptExecutor));
      if (!runSchema.shape.prompt.safeParse(prompt).success) {throw new Error("协作交接提示过长，请缩短本次 prompt；定稿方案会自动带入，无需重复粘贴。");}
      const run: RunRecord = { id: randomUUID(), taskId: task.id, stepKey: input.stepKey, role: input.role, state: "queued", binding: structuredClone(binding), configRevision: config.revision, requestHash: hash, prompt, afterRunId: input.afterRunId ?? null, resumeRunId: input.resumeRunId ?? null, sessionId: null, actualModel: null, pid: null, command, codexHome: binding.tool === "codex" ? home : null, authPaused: false, startedAt: this.clock(), endedAt: null, result: "", reason: "", artifactId: null, snapshot: null, findings: [], events: [] };
      if (input.scriptCommand) {run.scriptCommand = input.scriptCommand;}
      if (input.coordinatorStage) {run.coordinatorStage = input.coordinatorStage;}
      if (binding.tool === "claude-cage") {
        const currentEditor: RoleBinding = config.settings.cageEditor ?? { tool: "codex", model: null, effort: null, instructions: "" };
        const editor = retry?.cagePolish?.binding ?? currentEditor;
        if (editor.tool !== currentEditor.tool) {throw new Error("Cage 话术润色工具已变化，不能跨工具续接原评审。");}
        const editorPath = config.settings.tools[editor.tool];
        if (!editorPath) {throw new Error("请配置 Cage 话术润色者的 Codex 或 Antigravity 工具路径。");}
        if (editor.tool === "codex" && this.barriers.has(home)) {throw new Error("Codex 正在切换账号，Cage 话术润色等待切换完成。");}
        const brief = validateCageBrief(task, input.cageBrief ?? "");
        run.cagePolish = { binding: structuredClone(editor), command: await resolveExtensionCommand(editor.tool, editorPath),
          codexHome: editor.tool === "codex" ? home : null, state: "queued", result: "", reason: "", sessionId: null, actualModel: null,
          prompt: "請只潤飾下面的交接摘要，保留原意、技術名稱、事實與 C1、C2 等驗收代號。用臺灣軟體團隊日常溝通的自然繁體中文，客氣、直接，像跟同事商量。不要增加技術判斷或驗收條件，不要提及使用者的位置、時區、身分或本機資訊。不要呼叫工具或讀取檔案。只回傳潤飾後的摘要正文。\n\n" + brief + (editor.instructions ? "\n潤飾補充要求：\n" + editor.instructions : "") };
      }
      if (planning) {delete task.planApproval;}
      task.runs.push(run); task.state = "active"; task.reason = ""; await this.persist(task); this.cache.set(task.id, task);
      const remaining = Math.min(task.limits.runMinutes > 0 ? task.limits.runMinutes * 60000 : Infinity, task.limits.taskMinutes > 0 ? task.limits.taskMinutes * 60000 - elapsed : Infinity);
      const operation = this.execute(task, run, { command, ...(binding.tool === "codex" ? { codexHome: home } : {}) }, resumeSession, Number.isFinite(remaining) ? remaining : null);
      this.work.set(run.id, operation);
      void operation.finally(() => { this.work.delete(run.id); }).catch(() => undefined);
      return structuredClone(run);
    });
  }

  /** 记录总负责人 对最新规划互审的定稿；输入原任务/审查 ID、最终方案和意见依据；返回持久化任务副本，不启动 worker；未完成、过期、冲突、冻结或状态不可靠时抛 Error，输入和存储错误传播。 */
  async finalizePlan(value: FinalizePlanInput): Promise<TaskRecord> {
    const input = finalizePlanInputSchema.parse(value);
    return this.exclusive(async () => {
      const task = structuredClone(await this.task(input.taskId));
      if (!task.planReview) {throw new Error("本任务未开启规划互审，不能补写定稿记录。");}
      if (task.runs.some(run => run.state === "unknown")) {throw new Error("存在结果未知的运行，必须先核实，不能定稿。");}
      if (!["active", "blocked"].includes(task.state)) {throw new Error("任务已经结束，不能改写规划定稿。");}
      const reviews = latestPlanningRuns(task);
      const latest = reviews.at(-1);
      if (latest?.id !== input.reviewRunId) {throw new Error("定稿必须引用本任务最新的规划互审，审查 ID 不存在、归属不符或已过期。");}
      if (latest.state !== "succeeded") {throw new Error("最新规划互审尚未成功完成，不能定稿。");}
      if (task.planApproval?.reviewRunId === input.reviewRunId && task.planApproval.finalPlan === input.finalPlan && task.planApproval.decisionNotes === input.decisionNotes) {return structuredClone(task);}
      if (task.runs.some(pending)) {throw new Error("此任务仍有执行或审查进行中，不能定稿。");}
      if (task.planApproval) {throw new Error("该规划已有定稿，提交内容冲突；不得改写原定稿记录。");}
      if (task.runs.some(run => run.role === "executor" || run.role === "scriptExecutor")) {throw new Error("执行已经开始，规划记录已冻结。");}
      if (planningRoles(task).some(role => !reviews.some(run => run.role === role && run.state === "succeeded"))) {
        throw new Error("请先完成本任务配置的所有规划互审，再由总负责人 定稿。");
      }
      if (task.coordinatorRequired) {
        const coordinator = [...task.runs].reverse().find(run => run.role === "coordinator" && run.coordinatorStage === "finalize" && run.afterRunId === latest.id);
        if (coordinator?.state !== "succeeded") {throw new Error("请先由所选总负责人完成本轮定稿。");}
        const decision = coordinatorFinalSchema.parse(JSON.parse(coordinator.result));
        if (decision.finalPlan !== input.finalPlan || decision.decisionNotes !== input.decisionNotes) {throw new Error("请按总负责人的实际定稿内容记录方案和意见依据。");}
      }
      const blockers = reviews.flatMap(run => run.findings.filter(finding => finding.severity === "blocking"));
      // 检查可追溯性和最低解释量；意见是否有理仍由总负责人 负责，不能把长度校验当作语义证明。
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
  private prompt(task: TaskRecord, input: RunInput, instructions: string, separateScripts = false): string {
    if (input.role === "coordinator" && input.coordinatorStage) {
      const previous = task.runs.filter(run => run.state === "succeeded" && run.role !== "executor").slice(-6).map(run => ({ role: run.role, stage: run.coordinatorStage, result: run.result }));
      return `You are the selected project coordinator. Own the implementation plan, decisions on independent reviews, and final acceptance. Work read-only and do not delegate, modify files, commit or publish. Use only the actual evidence and current requirements.\nStage: ${input.coordinatorStage}\nGoal: ${task.goal}\nScope: ${JSON.stringify(task.scope)}\nAcceptance: ${JSON.stringify(task.criteria)}\nPrevious decisions and reviews: ${JSON.stringify(previous)}\nRole instructions: ${instructions}\nTask handoff: ${input.prompt}\nReturn ONLY JSON: ${coordinatorResultFormats[input.coordinatorStage]}`;
    }
    if (input.role === "scriptExecutor") {
      return `Run the authorized project script below, within its existing permissions. Report the command, exit status and relevant output. Stop on denial. Do not edit source or delegate.\nProject: ${task.project.root}\nScope: ${JSON.stringify(task.scope)}\nRole instructions: ${instructions}\nScript handoff: ${input.prompt}\nExecute this exact command: ${input.scriptCommand}`;
    }
    const review = input.role !== "executor" ? '\nReturn ONLY JSON: {"findings":[{"criterionId":"existing criterion ID","severity":"blocking or suggestion","description":"specific defect","evidence":"file/line, draft passage or test evidence"}]}. Return {"findings":[]} when no defect blocks acceptance. Do not invent extra requirements. Do not write files or run modifying commands. Use read tools; Codex may use read-only inspection commands inside its read-only sandbox. Do not delegate, commit, push, publish, or access credentials.' : "\nImplement within scope; preserve existing user changes. Report changed files, commands actually run and results, and any unmet criteria. Do not delegate, commit, push, publish, or access credentials.";
    const planning = (input.role === "planReviewer" || input.role === "planReviewer2") ? "\nReview the coordinator draft only. Check current requirement evidence, existing capabilities and dependencies, module ownership, and the smallest complete solution. Identify necessary cross-module effects and how to verify them. Advise only; the coordinator decides which findings to adopt or reject and explicitly finalizes the plan before execution." : "";
    // Scope 是提示中的业务边界，不是文件系统写入白名单；只读权限由原生工具控制。
    const draft = [...task.runs].reverse().find(run => run.role === "coordinator" && run.coordinatorStage === "plan" && run.state === "succeeded");
    const approved = input.role === "executor" && task.planReview ? `\nCoordinator final plan:\n${task.planApproval?.finalPlan}\nDecision notes:\n${task.planApproval?.decisionNotes}` : task.coordinatorRequired && draft ? `\nCoordinator plan:\n${coordinatorPlanSchema.parse(JSON.parse(draft.result)).plan}` : "";
    const scriptHandoff = separateScripts && input.role === "executor" ? "\nA separate script executor is configured. Give the parent the exact project script, arguments, working directory and expected result for planned script steps; the parent dispatches run_script and collects the result. Never report an unexecuted step as complete." : "";
    return `You are a delegated ${input.role}; the coordinator remains responsible for planning and final acceptance.\nGoal: ${task.goal}\nScope: ${JSON.stringify(task.scope)}\nAcceptance: ${JSON.stringify(task.criteria)}\nRole instructions: ${instructions}\nTask instructions: ${input.prompt}${approved}${planning}${review}${scriptHandoff}`;
  }

  /** 启动并跟踪一次工具；输入内部任务/调用/路径/会话/剩余毫秒（null 不限时）；返回完成 Promise；错误转为记录，不自动重发。 */
  private async execute(task: TaskRecord, run: RunRecord, profile: ToolProfile, resumeSession: string | null, milliseconds: number | null): Promise<void> {
    let polishing = false;
    let preparing = false;
    let bytes = 0;
    const isStopped = (): boolean => this.stops.has(run.id) || run.endedAt !== null;
    const stoppedResult = (text = ""): WorkerResult => {
      const reason = this.stops.get(run.id) ?? run.reason;
      const cancelled = reason === "用户取消任务。" || run.authPaused;
      return { state: run.state === "unknown" ? "unknown" : cancelled ? "cancelled" : "failed", text, reason };
    };
    const stop = async (reason: string): Promise<void> => {
      this.stops.set(run.id, reason);
      const handle = this.handles.get(run.id);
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
      if (value.kind === "session") {void this.exclusive(() => this.persist(task)).catch(() => { this.stops.set(run.id, "无法保存运行身份，已停止。"); void this.handles.get(run.id)?.cancel(); });}
    };
    // Keep the same run, time budget and cancellation target through a failed preflight.
    const invoke = async (request: WorkerRequest, onEvent: (value: WorkerEvent) => void): Promise<WorkerResult> => {
      const adapter = this.adapters[request.run.binding.tool];
      for (let attempt = 0; !isStopped(); attempt++) {
        const handle = await adapter.start({ ...request, isStopped, onPhase: phase => { preparing = phase === "preparing"; } }, onEvent);
        this.handles.set(run.id, handle); run.pid = handle.pid; run.state = "running";
        await this.exclusive(() => this.persist(task));
        if (isStopped() && !await handle.cancel()) {
          return { state: "unknown", text: "", reason: "无法核实子进程已停止。" };
        }
        const result = await handle.done;
        if (result.state === "unknown") {return result;}
        if (isStopped()) {return stoppedResult(result.text);}
        if (!result.retryablePreflight || result.state !== "failed") {return result;}
        const wait = preflightRetryDelays[attempt];
        if (!wait) {return { ...result, reason: "连接预检重试已达上限。" + result.reason };}
        this.handles.delete(run.id); run.pid = null;
        emit({ kind: "error", text: `网络预检中断，尚未提交给模型。${wait / 1000} 秒后重试（${attempt + 1}/${preflightRetryDelays.length}）。`, time: this.clock() });
        await this.exclusive(() => this.persist(task));
        await delay(wait);
      }
      return stoppedResult();
    };
    try {
      if (this.stops.has(run.id)) { await this.finish(task, run, { state: "cancelled", text: "", reason: this.stops.get(run.id) ?? "已取消。" }); return; }
      const polish = run.cagePolish;
      if (polish) {
        polishing = true;
        polish.state = "running";
        const editorRun: RunRecord = { ...structuredClone(run), role: "cageEditor", binding: polish.binding, command: polish.command, codexHome: polish.codexHome, prompt: polish.prompt };
        const rewritten = await invoke({ task: structuredClone(task), run: editorRun,
          profile: { command: polish.command, ...(polish.codexHome ? { codexHome: polish.codexHome } : {}) }, resumeSession: null }, value => {
          if (value.kind === "session") {polish.sessionId = value.text;}
          if (value.kind === "model") {polish.actualModel = value.text;}
          emit({ ...value, kind: "text", text: `[Cage 话术润色 · ${polish.binding.tool}] ${value.text}` });
        });
        polish.state = rewritten.state; polish.reason = rewritten.reason;
        if (run.endedAt !== null) {return;}
        if (rewritten.state !== "succeeded" || this.stops.has(run.id)) {await this.finish(task, run, rewritten); return;}
        // Validate the actual model output again before sending it to Cage.
        polish.result = validateCageBrief(task, rewritten.text);
        if (run.role === "cageEditor") {throw new Error("内部润色运行不能再次派发 Cage。");}
        run.prompt = prepareCageBrief(task, { taskId: task.id, stepKey: run.stepKey, role: run.role,
          ...(run.coordinatorStage ? { coordinatorStage: run.coordinatorStage } : {}), prompt: "", expectedRevision: run.configRevision, cageBrief: polish.result });
        await this.exclusive(() => this.persist(task));
        this.handles.delete(run.id);
        polishing = false;
        if (this.stops.has(run.id)) {await this.finish(task, run, { state: "cancelled", text: "", reason: this.stops.get(run.id) ?? "已取消。" }); return;}
      }
      const result = await invoke({ task: structuredClone(task), run: structuredClone(run), profile, resumeSession }, emit);
      if (run.endedAt === null) {await this.finish(task, run, result);}
    } catch (error) {
      if (run.state === "unknown" && run.endedAt !== null) {return;}
      const handle = this.handles.get(run.id);
      const stopped = !(error instanceof UnconfirmedStopError) && (!handle || await handle.cancel());
      // 没有输出、没有 PID 或错误文字都不能单独证明执行者没动过文件。
      if (run.role === "executor" && stopped && !handle && preparing && !run.events.some(e => e.kind === "tool")) {
        run.executionNotStarted = true;
      }
      if (stopped && this.stops.has(run.id) && run.endedAt === null) {
        await this.finish(task, run, stoppedResult());
        return;
      }
      if (polishing && run.cagePolish) {run.cagePolish.state = stopped ? "failed" : "unknown"; run.cagePolish.reason = diagnostic(error instanceof Error ? error.message : String(error));}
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
        else if (run.role === "coordinator") {
          try {
            const parsed: unknown = JSON.parse(run.result.trim().replace(/^```(?:json)?\s*/, "").replace(/\s*```$/, ""));
            const schema = run.coordinatorStage === "plan" ? coordinatorPlanSchema : run.coordinatorStage === "finalize" ? coordinatorFinalSchema : coordinatorAcceptanceSchema;
            const decision = schema.parse(parsed);
            if (run.binding.tool === "claude-cage") {
              if ("plan" in decision) {decision.plan = restoreCageReferences(task, decision.plan);}
              if ("finalPlan" in decision) {decision.finalPlan = restoreCageReferences(task, decision.finalPlan); decision.decisionNotes = restoreCageReferences(task, decision.decisionNotes);}
            }
            if ("evidence" in decision && run.binding.tool === "claude-cage") {decision.evidence = restoreCageCriteria(task, decision.evidence);}
            if ("evidence" in decision && decision.evidence.some(row => !task.criteria.some(criterion => criterion.id === row.criterionId))) {throw new Error("总负责人引用了未提供的验收条件。");}
            run.result = JSON.stringify(decision);
          } catch (error) {run.state = "failed"; run.reason = `总负责人结果无效：${diagnostic(String(error))}`;}
        } else if (run.role !== "scriptExecutor") {
          try {
            const parsed: unknown = JSON.parse(run.result.trim().replace(/^```(?:json)?\s*/, "").replace(/\s*```$/, ""));
            const findings = reviewSchema.parse(parsed).findings;
            run.findings = run.binding.tool === "claude-cage" ? restoreCageCriteria(task, findings) : findings;
            if (run.findings.some(finding => !task.criteria.some(criterion => criterion.id === finding.criterionId))) {throw new Error("审查引用了不存在的验收条件。");}
            if (repeatedBlock(task)) { task.state = "blocked"; task.reason = "相同产物重复出现相同阻塞意见，已停止返工。"; }
          } catch (error) { run.state = "failed"; run.reason = `审查结果无效：${diagnostic(String(error))}`; }
        }
      }
      if (run.state !== "succeeded" && task.state !== "cancelled") { task.state = "blocked"; task.reason = run.reason || "调用未完成，等待总负责人 或用户处理。"; }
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
    const original = run.cagePolish && run.cagePolish.state !== "succeeded" ? run.cagePolish : run;
    await this.adapters[original.binding.tool]?.reconcile?.({ command: original.command }, run.id);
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

  /** 记录总负责人 的逐项验收结论；输入任务/状态/证据；返回关闭记录；缺证据或运行未停止时拒绝关闭。 */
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
        if (task.coordinatorRequired) {
          const accepted = [...task.runs].reverse().find(run => run.role === "coordinator" && run.coordinatorStage === "accept" && run.afterRunId === produced.id);
          if (accepted?.state !== "succeeded") {throw new Error("请先由所选总负责人验收当前执行产物。");}
          const decision = coordinatorAcceptanceSchema.parse(JSON.parse(accepted.result));
          if (!decision.approved || JSON.stringify(decision.evidence) !== JSON.stringify(input.evidence)) {throw new Error("总负责人尚未批准通过，或验收证据与其实际结论不一致。");}
        }
        const config = await this.store.getProjectConfig(task.project.root);
        const reviews = task.runs.filter(run => (run.role === "reviewer" || run.role === "reviewer2") && run.afterRunId === produced.id && run.state === "succeeded");
        if (reviewRoles.some(role => config?.settings[role] && !reviews.some(run => run.role === role))) {throw new Error("已配置的独立审查尚未完成，不能跳过审查标记通过。");}
        if (reviews.some(run => run.findings.some(finding => finding.severity === "blocking")) && (input.reviewNotes?.trim().length ?? 0) < 16) {
          throw new Error("存在阻塞審查意見，总负责人 必須記錄驗收的具體證據和理由。");
        }
      }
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
        const editorActive = run.cagePolish?.binding.tool === "codex" && ["queued", "running"].includes(run.cagePolish.state) && run.cagePolish.codexHome === home;
        if ((!editorActive && (run.binding.tool !== "codex" || run.codexHome !== home)) || !pending(run)) {continue;}
        if (run.state === "unknown") {throw new Error("Codex 执行任务结果未知，切号前必须核实。");}
        run.authPaused = true;
        this.stops.set(run.id, "账号切换已停止当前 Codex 调用，等待主会话按明确 ID 续接。");
        const handle = this.handles.get(run.id); if (handle && !(await handle.cancel())) {throw new Error("Codex 子进程尚未停止，暂不切号。");}
        await this.work.get(run.id);
        if (pending(run)) {throw new Error("无法核实 Codex 执行任务已停止，暂不切号。");}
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
