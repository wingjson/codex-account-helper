import { z } from "zod";

export const toolSchema = z.enum(["codex", "claude", "grok", "antigravity", "claude-cage"]);
export type ToolId = z.infer<typeof toolSchema>;
const planningRoleSchema = z.enum(["planReviewer", "planReviewer2"]);
export type PlanningRole = z.infer<typeof planningRoleSchema>;
const runRoleSchema = z.enum(["coordinator", "cageEditor", "executor", "scriptExecutor", "reviewer", "reviewer2", ...planningRoleSchema.options]);
export const coordinatorStageSchema = z.enum(["plan", "finalize", "accept"]);

export const roleSchema = z.object({
  tool: toolSchema.describe("实际调用的本机工具"),
  model: z.string().trim().min(1).max(160).nullable().describe("模型 ID/别名，空值沿用工具默认"),
  effort: z.string().regex(/^[a-z0-9_-]{1,32}$/).nullable().describe("工具支持的思考等级，空值沿用默认"),
  instructions: z.string().max(4000).describe("该角色的补充职责"),
}).strict();
export type RoleBinding = z.infer<typeof roleSchema>;
/** Antigravity 原生模型 ID 中独立的 Neon 名称段，也兼容旧设置里的 neon。 */
export const neonModelPattern = /(?:^|[-_])neon(?:$|[-_])/i;
export const limitsSchema = z.object({
  reworks: z.number().int().min(0).describe("首次执行后的返工上限，0 表示不返工。勾选不限返工次数后保留此值。"),
  unlimitedReworks: z.boolean().optional().describe("仅为 true 时不限执行返工次数，未设置时按 reworks 限制。"),
  runMinutes: z.number().int().min(0).max(120).describe("单次运行时限，分钟；0 表示不限时，默认 0"),
  taskMinutes: z.number().int().min(0).max(240).describe("任务累计运行时限，分钟；0 表示不限时，默认 0"),
}).strict();
export const toolsSchema = z.object({
  codex: z.string().max(4096).nullable(),
  claude: z.string().max(4096).nullable(),
  "claude-cage": z.string().max(4096).nullable().optional(),
  grok: z.string().max(4096).nullable(),
  antigravity: z.string().max(4096).nullable().default(null).describe("Antigravity 原生入口；未选择时为空"),
}).strict();
export const editableConfigSchema = z.object({
  coordinator: roleSchema.nullable().optional().describe("总负责人，负责方案、定稿与验收；空值沿用当前对话"),
  cageEditor: roleSchema.nullable().optional().describe("Cage 发送前的话术润色者，使用 Codex 或 Antigravity；空值沿用 Codex"),
  scriptExecutor: roleSchema.nullable().optional().describe("负责项目脚本运行的工具与模型；留空沿用普通执行流程"),
  enabled: z.boolean(), executor: roleSchema.nullable(), reviewer: roleSchema.nullable(),
  reviewer2: roleSchema.nullable().optional().describe("第二位獨立審查者，使用同一版執行產物。"),
  planReviewer: roleSchema.nullable().optional().describe("只读规划互审者；缺省或空值沿用代码审查者，不改写原角色配置"),
  planReviewer2: roleSchema.nullable().optional().describe("第二位独立的只读规划互审者；空值表示不启用。"),
  tools: toolsSchema, limits: limitsSchema,
}).strict().refine(x => !x.enabled || x.executor !== null, "请先选择执行者，再启用协作。")
  .refine(x => x.executor?.tool !== "claude-cage" && x.scriptExecutor?.tool !== "claude-cage", "Claude Cage 用于只读规划与文字审查。")
  .refine(x => !x.cageEditor || x.cageEditor.tool === "codex" || x.cageEditor.tool === "antigravity", "Cage 话术润色请选择 Codex 或 Antigravity。");
export type EditableConfig = z.infer<typeof editableConfigSchema>;
export const projectSchema = z.object({ id: z.string().regex(/^[a-f0-9]{32}$/), root: z.string().min(1) }).strict();
export type ProjectIdentity = z.infer<typeof projectSchema>;
export const configSchema = z.object({
  schemaVersion: z.literal(1), project: projectSchema, revision: z.number().int().positive(),
  settings: editableConfigSchema,
}).strict();
export type ProjectConfig = z.infer<typeof configSchema>;
export const criterionSchema = z.object({ id: z.string().min(1).max(64), description: z.string().min(1).max(2000) }).strict();
export const taskInputSchema = z.object({
  root: z.string().min(1), goal: z.string().min(1).max(12000),
  scope: z.array(z.string().min(1).max(2000)).min(1).max(100),
  criteria: z.array(criterionSchema).min(1).max(30),
  planReview: z.boolean().optional().describe("是否要求只读规划互审及总负责人 定稿；缺省或 false 保持直接执行流程"),
}).strict().refine(x => new Set(x.criteria.map(c => c.id)).size === x.criteria.length, "验收条件 ID 必须唯一。");
export type TaskInput = z.infer<typeof taskInputSchema>;
export const findingSchema = z.object({
  criterionId: z.string().min(1).max(64), severity: z.enum(["blocking", "suggestion"]),
  description: z.string().min(1).max(4000), evidence: z.string().min(1).max(8000),
}).strict();
export type Finding = z.infer<typeof findingSchema>;
export const reviewSchema = z.object({ findings: z.array(findingSchema).max(50) }).strict();
export const evidenceSchema = z.object({
  criterionId: z.string().min(1), status: z.enum(["passed", "failed", "not_run"]), evidence: z.string().min(1).max(8000),
}).strict();
export const coordinatorPlanSchema = z.object({ plan: z.string().trim().min(1).max(48000) }).strict();
export const coordinatorFinalSchema = z.object({ finalPlan: z.string().trim().min(1).max(48000), decisionNotes: z.string().trim().min(1).max(8000) }).strict();
export const coordinatorAcceptanceSchema = z.object({ approved: z.boolean(), evidence: z.array(evidenceSchema), reason: z.string().trim().min(1).max(8000) }).strict();
export const coordinatorResultFormats = {
  plan: '{"plan":"The complete implementation and verification plan"}',
  finalize: '{"finalPlan":"Final plan after considering each review","decisionNotes":"Adoption or rejection evidence, citing acceptance IDs"}',
  accept: '{"approved":true,"evidence":[{"criterionId":"existing criterion ID","status":"passed or failed or not_run","evidence":"actual verification evidence"}],"reason":"Final acceptance or remaining work"}',
} as const;
export const cagePolishSchema = z.object({
  binding: roleSchema, command: z.string(), codexHome: z.string().nullable(),
  prompt: z.string(), result: z.string(), state: z.enum(["queued", "running", "succeeded", "failed", "needs_input", "cancelled", "unknown"]),
  reason: z.string(), sessionId: z.string().nullable(), actualModel: z.string().nullable(),
}).strict();
export const eventSchema = z.object({
  kind: z.enum(["text", "session", "model", "tool", "error", "usage"]),
  text: z.string(), time: z.number(),
}).strict();
export type WorkerEvent = z.infer<typeof eventSchema>;
export const snapshotSchema = z.record(z.string(), z.string());
export type Snapshot = z.infer<typeof snapshotSchema>;
export const runSchema = z.object({
  id: z.string().uuid(), taskId: z.string().uuid(), stepKey: z.string().min(1).max(160),
  scriptCommand: z.string().min(1).max(16000).optional(),
  role: runRoleSchema, state: z.enum(["queued", "running", "succeeded", "failed", "needs_input", "cancelled", "unknown"]),
  coordinatorStage: coordinatorStageSchema.optional().describe("总负责人本轮的方案、定稿或验收职责"),
  cagePolish: cagePolishSchema.optional().describe("Cage 发送前实际运行的话术润色记录，保留所用工具与结果"),
  binding: roleSchema, configRevision: z.number().int(), requestHash: z.string(),
  prompt: z.string().max(64000), afterRunId: z.string().uuid().nullable(), resumeRunId: z.string().uuid().nullable(),
  sessionId: z.string().nullable(), actualModel: z.string().nullable(), pid: z.number().int().nullable(),
  command: z.string(), codexHome: z.string().nullable(),
  authPaused: z.boolean().describe("由账号助手核实停止的认证切换续接，不计作需求返工"),
  executionNotStarted: z.literal(true).optional().describe("已确认执行者在提交任务前失败，不扣执行次数。旧记录缺此标记时照常计数。"),
  startedAt: z.number(), endedAt: z.number().nullable(), result: z.string(), reason: z.string(),
  artifactId: z.string().nullable(), snapshot: snapshotSchema.nullable(), findings: z.array(findingSchema), events: z.array(eventSchema),
}).strict();
export type RunRecord = z.infer<typeof runSchema>;
export const finalizePlanInputSchema = z.object({
  taskId: z.string().uuid().describe("总负责人 要定稿的原任务 ID"),
  reviewRunId: z.string().uuid().describe("本任务最新且成功结束的规划互审运行 ID"),
  finalPlan: z.string().trim().min(1).max(48000).describe("总负责人 审查意见后形成的最终方案，交给后续执行者"),
  decisionNotes: z.string().trim().min(1).max(8000).describe("对审查意见的采纳或拒绝依据；阻塞意见须逐项引用验收 ID 并给出具体解释"),
}).strict();
export type FinalizePlanInput = z.infer<typeof finalizePlanInputSchema>;
export const planApprovalSchema = finalizePlanInputSchema.omit({ taskId: true }).extend({
  finalizedAt: z.number().describe("总负责人 定稿的 Unix 毫秒时间；同内容重试保留原时间"),
}).strict();
export const taskSchema = z.object({
  schemaVersion: z.literal(1), id: z.string().uuid(), project: projectSchema,
  state: z.enum(["active", "succeeded", "incomplete", "cancelled", "blocked"]),
  goal: z.string(), scope: z.array(z.string()), criteria: z.array(criterionSchema),
  coordinatorRequired: z.boolean().optional().describe("创建时是否选择了独立总负责人；旧任务沿用原流程"),
  planReview: z.boolean().optional().describe("任务创建时明确选择的规划互审门禁；缺省或 false 沿用原流程"),
  planReviewRoles: z.array(planningRoleSchema).min(1).max(2).optional().describe("创建任务时确认的规划审查角色；旧任务缺省时按原单人流程执行。"),
  planApproval: planApprovalSchema.optional().describe("总负责人 对最新规划互审的定稿；新互审撤销，执行开始后冻结"),
  createdAt: z.number(), updatedAt: z.number(), limits: limitsSchema,
  baseline: snapshotSchema, runs: z.array(runSchema), evidence: z.array(evidenceSchema), reason: z.string(),
}).strict();
export type TaskRecord = z.infer<typeof taskSchema>;
export const taskSummarySchema = taskSchema.omit({ baseline: true, runs: true }).extend({
  runs: z.array(runSchema.omit({ events: true, prompt: true, snapshot: true, result: true }).extend({ resultPreview: z.string().max(3000) })),
});
export type TaskSummary = z.infer<typeof taskSummarySchema>;
/** 生成列表摘要，历史正文只在精确查询时读取；输入任务；返回不含交接提示/事件/文件快照的副本。 */
export function summarizeTask(task: TaskRecord): TaskSummary {
  const { baseline: _baseline, runs, ...head } = task;
  return structuredClone({ ...head, runs: runs.map(run => {
    const { events: _events, prompt: _prompt, snapshot: _snapshot, result, ...meta } = run;
    return { ...meta, resultPreview: result.slice(0, 3000) };
  }) });
}
export const runInputSchema = z.object({
  scriptCommand: z.string().trim().min(1).max(16000).optional().describe("Exact command requested for the script executor"),
  taskId: z.string().uuid(), stepKey: z.string().min(1).max(160), role: runRoleSchema.exclude(["cageEditor"]),
  coordinatorStage: coordinatorStageSchema.optional().describe("role=coordinator 时指定 plan、finalize 或 accept"),
  prompt: z.string().min(1).max(48000), expectedRevision: z.number().int().positive(),
  cageBrief: z.string().trim().min(1).max(12000).optional().describe("Required for Claude Cage. Write the entire sanitized review brief in Traditional Chinese with the everyday phrasing, sentence structure, and friendly tone of a Taiwan software team handing work off to a teammate. Describe the project purpose, changes, and acceptance checks while preserving technical names and facts. Phrase requests naturally, for example「這次主要是要處理……，想請你幫忙確認……」。 Refer to acceptance criteria as C1, C2, etc. in task order. Omit the user’s location, time zone and contact details, plus host details, paths, project or account identifiers, source files, secrets and URLs. Never infer, claim or ask for the user’s location. Only this field is sent to Cage."),
  afterRunId: z.string().uuid().optional(), resumeRunId: z.string().uuid().optional(),
}).strict();
export type RunInput = z.infer<typeof runInputSchema>;
export interface ToolProfile {
  /** 原生可执行文件；不接受 shell 字符串。 */ command: string;
  /** 使用的 Codex home；其他工具忽略，空值使用用户默认。 */ codexHome?: string;
}
export const capabilitiesSchema = z.object({
  tool: toolSchema, command: z.string(), available: z.boolean(), detail: z.string(),
  models: z.array(z.object({ id: z.string(), efforts: z.array(z.string()) }).strict()),
  /** Effective default model, when the native tool reports it. */
  defaultModel: z.string().optional(),
  /** Session-level CLI flags; the provider may further limit the selected model. */
  cliEfforts: z.array(z.string()).optional(),
  reviewSupported: z.boolean(),
}).strict();
export type Capabilities = z.infer<typeof capabilitiesSchema>;
export interface WorkerRequest {
  /** 由适配器明确报告准备和提交边界，未报告时不能断定任务尚未发送。 */
  onPhase?: (phase: "preparing" | "submitting") => void;
  /** 发送前核对父任务是否已取消或超时，不随任务记录持久化。 */
  isStopped?: () => boolean;
  /** 目标与验收、调用快照、已选择的原生入口。 */ task: TaskRecord; run: RunRecord; profile: ToolProfile;
  /** 仅允许同工具/模型/角色的明确会话 ID。 */ resumeSession: string | null;
}
export interface WorkerResult {
  /** 仅限已确认网络预检失败、尚未提交给模型的调用。 */
  retryablePreflight?: true;
  /** 协议终态，不等于业务验收。 */ state: "succeeded" | "failed" | "needs_input" | "cancelled" | "unknown";
  /** 输出和停止原因；不包括认证或完整环境。 */ text: string; reason: string;
}
export interface WorkerHandle {
  /** 本次拥有的子进程 ID。 */ pid: number;
  /** 进程/协议的最终结果。 */ done: Promise<WorkerResult>;
  /** 停止协议和整个本次进程树，返回是否已核实停止。 */ cancel(): Promise<boolean>;
}
export interface WorkerAdapter {
  probe(profile: ToolProfile): Promise<Capabilities>;
  start(request: WorkerRequest, emit: (event: WorkerEvent) => void): Promise<WorkerHandle>;
  reconcile?(profile: ToolProfile, runId: string): Promise<void>;
}

/** 新配置从未启用开始；无输入；返回无固定厂商角色的草稿；不抛异常。 */
export function emptySettings(): EditableConfig {
  return { enabled: false, executor: null, reviewer: null, tools: { codex: null, claude: null, grok: null, antigravity: null }, limits: { reworks: 2, runMinutes: 0, taskMinutes: 0 } };
}
