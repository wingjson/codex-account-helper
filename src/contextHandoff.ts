import { projectTitle, summaryPrompt } from "../media/official-bridge.cjs";
import { z } from "zod";
import { resolve } from "node:path";
import { record, type SessionState } from "./models";
import { normalizeNativePath } from "./utils/nativePaths";

/** 官方会话 UUID；不根据标题或最近使用顺序猜测身份。 */
export const sessionIdSchema = z.string().regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i);
const approvalSchema = z.union([
  z.enum(["never", "on-request", "untrusted"]),
  z.object({ granular: z.object({ sandbox_approval: z.boolean(), rules: z.boolean(), mcp_elicitations: z.boolean(), request_permissions: z.boolean().optional(), skill_approval: z.boolean().optional() }).strict() }).strict(),
]);
/** 仅当前协议中能精确传递的本地沙箱；未知策略不得降级为更宽权限。 */
export const handoffSandboxSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("dangerFullAccess") }).strict(),
  z.object({ type: z.literal("readOnly"), networkAccess: z.boolean().optional() }).strict(),
  z.object({ type: z.literal("workspaceWrite"), writableRoots: z.array(z.string()), networkAccess: z.boolean(), excludeTmpdirEnvVar: z.boolean().optional(), excludeSlashTmp: z.boolean().optional() }).strict(),
]);
/** 必须从原会话真实上下文捕获，不用默认值替代模型或权限。 */
export const handoffSettingsSchema = z.object({
  /** 原轮次的实际工作目录。 */ cwd: z.string().min(1),
  /** 原模型标识；保留思考开关和等级。 */ model: z.string().min(1),
  /** 原模型供应商；存在时原样继承。 */ modelProvider: z.string().min(1).optional(),
  /** 原推理等级，null 表示原协议未指定。 */ effort: z.string().min(1).nullable(),
  /** 原审批策略，含细粒度策略。 */ approvalPolicy: approvalSchema,
  /** 原审批评审者；缺失时保留官方默认。 */ approvalsReviewer: z.enum(["user", "auto_review"]).optional(),
  /** 原有效沙箱，转换为当前 app-server 的字段命名。 */ sandboxPolicy: handoffSandboxSchema,
  /** 官方内置工作区配置，已按原目录核对有效权限。 */ permissions: z.literal(":workspace").optional(),
  /** 原禁用插件，避免新会话重新启用。 */ disabledPluginIds: z.array(z.string()),
  /** 原思考摘要显示偏好。 */ summary: z.string().nullable().optional(),
  /** 原服务速度档位；存在时原样继承。 */ serviceTier: z.string().optional(),
}).strict();
export type HandoffSettings = z.infer<typeof handoffSettingsSchema>;

/** 引文来自原始用户事件，不能从助手摘要反向生成。 */
export const handoffUserMessageSchema = z.object({
  /** 原始用户事件所在的官方日志绝对路径。 */ logPath: z.string().min(1),
  /** 原始事件在 JSONL 日志中的一基行号。 */ sourceLine: z.number().int().positive(),
  /** 脱敏且有界的用户原话；省略中段时明确提示核对原文。 */ text: z.string().trim().min(1).max(1600),
}).strict();
export type HandoffUserMessage = z.infer<typeof handoffUserMessageSchema>;

export const handoffSummarySchema = z.object({
  /** 原授权任务是否还有可直接执行的剩余工作。 */ status: z.enum(["continue", "complete", "blocked", "paused"]),
  /** 可独立接续的摘要；过长须停止，不截断丢失约束。 */ summary: z.string().trim().min(1).max(12000),
}).strict();
export const handoffRecordSchema = z.object({
  /** 格式版本，仅解析当前结构。 */ version: z.literal(1),
  /** 原会话标识。 */ id: sessionIdSchema,
  /** 首次观察时已有的压缩次数，用于忽略旧事件。 */ baseline: z.number().int().nonnegative(),
  /** 首次观察时的固定日志字节末尾，重载和大日志回填保持不变。 */ cutoff: z.number().int().nonnegative(),
  /** 每个外部提交前先落盘；sent 只重试打开页面，unknown 阻止重发。 */ phase: z.enum(["initializing", "watching", "pending", "summary-submitting", "summarizing", "ready", "creating", "created", "sending", "sent", "done", "cancelled", "failed", "unknown"]),
  /** 取消时已读到的压缩次数；旧版记录缺失时使用其文件修改时间。 */ cancelledThrough: z.number().int().nonnegative().optional(),
  /** 摘要提交前等待完成的工作轮次；新用户轮次到来时更新。 */ sourceTurnId: z.string().optional(),
  /** 官方确认接受的摘要轮次。 */ summaryTurnId: z.string().optional(),
  /** 原会话日志，用于按需核实详情。 */ logPath: z.string().optional(),
  /** 摘要生成前捕获的原设置。 */ settings: handoffSettingsSchema.optional(),
  /** 已验证的有限摘要。 */ summary: handoffSummarySchema.optional(),
  /** 摘要提交前冻结的近期用户引文，最多六条，保持来源和先后顺序。 */ recentUserMessages: z.array(handoffUserMessageSchema).max(6).optional(),
  /** 已确认创建的新会话，永不使用最近会话猜测。 */ targetId: sessionIdSchema.optional(),
  /** 摘要前捕获的标题，创建时加上日期和序号，页面重试沿用已保存的标题。 */ targetTitle: z.string().trim().min(1).max(160).optional(),
  /** 首次命名已确认，重试打开页面时不再覆盖用户自定义的标题。 */ titleApplied: z.literal(true).optional(),
  /** 已确认开始的新会话轮次。 */ targetTurnId: z.string().optional(),
});
export type HandoffRecord = z.infer<typeof handoffRecordSchema>;

export interface HandoffSnapshot {
  /** 已核对的原会话标识。 */ id: string;
  /** 官方目录内的真实日志路径。 */ logPath: string;
  /** 数据库中的当前工作目录。 */ cwd: string;
  /** 原会话在官方历史列表中的标题；旧记录缺失时使用原 ID。 */ title?: string;
  /** 日志已读到当前完整行末尾；落后时不得提交。 */ caughtUp: boolean;
  /** 已完成压缩次数。 */ compaction: number;
  /** 首次观察前已有的压缩次数，不包含回填过程中追加的事件。 */ historicalCompaction: number;
  /** 初次观察时固定的日志末尾。 */ cutoff: number;
  /** 最近压缩所属轮次。 */ compactionTurnId?: string;
  /** 最近压缩在官方日志中的时间，单位为 Unix 毫秒。 */ compactionAt?: number;
  /** 当前最后轮次。 */ turnId?: string;
  /** 官方 IPC 确认的运行状态，undefined 表示未知。 */ running?: boolean;
  /** 原会话业务状态。 */ outcome: SessionState["outcome"];
  /** 持续目标状态；活动目标留在原会话执行。 */ goalStatus?: string;
  /** 真实模型、权限等设置；未知时不交接。 */ settings?: HandoffSettings;
  /** 当前已完成轮次的最后回复。 */ message?: string;
  /** 最后用户消息必须仍是摘要请求，防止用户在同一轮次追加了其它指示。 */ lastUserMessage?: string;
  /** 独立于模型摘要提取的近期用户引文，包含上一代交接保留的原话。 */ recentUserMessages: HandoffUserMessage[];
}

export interface HandoffPorts {
  /** 无输入；是否仍允许提交；不抛约定异常。 */ allowed(): boolean;
  /** 输入原 ID；返回持久化记录或 undefined；损坏记录抛错。 */ load(id: string): Promise<HandoffRecord | undefined>;
  /** 输入旧版取消记录的 ID；返回文件修改时间（Unix 毫秒）；文件错误传播。 */ legacyCancelledAt(id: string): Promise<number>;
  /** 输入记录；原子保存完成返回 void；文件错误传播。 */ save(row: HandoffRecord): Promise<void>;
  /** 输入原 ID 和已持久化的初始字节边界；返回新鲜状态；身份或读取错误传播。 */ snapshot(id: string, cutoff?: number): Promise<HandoffSnapshot>;
  /** 输入原 ID、提示、设置及预期工作轮次；返回官方接受的摘要轮次；明确未提交返回 undefined，未知结果抛错。 */ startSummary(id: string, prompt: string, settings: HandoffSettings, expectedTurnId: string): Promise<string | undefined>;
  /** 输入待创建的记录和当日基础标题；分配序号并持久化创建阶段，返回保存的记录；存储错误传播。 */ prepareCreation(row: HandoffRecord, title: string): Promise<HandoffRecord>;
  /** 输入原设置；返回全新官方会话 ID；未知结果抛错。 */ create(settings: HandoffSettings): Promise<string>;
  /** 输入原/新 ID；在原位置激活新会话并关闭旧标签；失败保留记录并抛错。 */ open(source: string, target: string): Promise<void>;
  /** 输入新 ID、摘要和设置；返回官方接受轮次；未知结果抛错。 */ startContinuation(id: string, prompt: string, settings: HandoffSettings): Promise<string>;
  /** 输入简短中文状态；无返回；不输出对话正文。 */ notice(message: string): void;
}

/** 摘要回合不继续实现，也不生成凭据或整段历史。 */
export { summaryPrompt } from "../media/official-bridge.cjs";

/** 脱敏交接文本中的常见凭据；输入任意文本；返回保留其它内容的文本；不抛约定异常。 */
export function redactHandoffText(text: string): string {
  return text.replace(/-----BEGIN ([A-Z ]*PRIVATE KEY[A-Z ]*)-----[\s\S]*?(?:-----END \1-----|$)/g, "[已隐藏私钥]")
    .replace(/\b(?:sk-|xai-)[A-Za-z0-9_-]{12,}/g, "[已隐藏]")
    .replace(/(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?![A-Za-z0-9_-])/g, "[已隐藏]")
    .replace(/\bBearer[ \t]+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [已隐藏]")
    .replace(/\b(Authorization[ \t]*:[ \t]*)(?:Basic|Bearer)[ \t]+[A-Za-z0-9._~+/-]+=*/gi, "$1[已隐藏]")
    .replace(/(^|[\r\n])([ \t]*(?:cookie|set-cookie|authorization)[ \t]*:[ \t]*)[^\r\n]*/gi, "$1$2[已隐藏]")
    .replace(/((?<![\w.-])["']?(?:(?:[\w.-]{1,64}[_-])?(?:token|secret|password|passwd|api[_-]?key)|apiKey|authorization|cookie|密码|密钥|令牌)["']?\s*[:=]\s*)(?!\[已隐藏(?:私钥)?\])(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^\s,;，；}\]&]+)/gi, "$1[已隐藏]");
}

/** 保留最近六条可追溯的用户引文；输入按时间排列的引文；返回去重、脱敏的独立副本；不抛约定异常。 */
export function retainUserMessages(messages: readonly HandoffUserMessage[]): HandoffUserMessage[] {
  const unique = new Map<string, HandoffUserMessage>();
  for (const message of messages) {unique.set(`${message.logPath}:${message.sourceLine}`, { ...message, text: redactHandoffText(message.text) });}
  return [...unique.values()].slice(-6);
}

/** 提取用户事件中的真实要求；输入原消息、日志路径及一基行号；返回脱敏有界引文或 undefined；不抛约定异常。 */
export function captureUserMessage(message: string, logPath: string, sourceLine: number): HandoffUserMessage | undefined {
  let text = message.trim();
  if (text.startsWith("# AGENTS.md instructions")) {
    const end = text.lastIndexOf("</INSTRUCTIONS>");
    if (end < 0) {return undefined;}
    text = text.slice(end + "</INSTRUCTIONS>".length).trim();
  }
  text = text.replace(/<(environment_context|INSTRUCTIONS|subagent_notification)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/g, "").trim();
  if (!text || text === summaryPrompt || text.startsWith("当前对话首次压缩后需要交接到全新对话。此轮仅生成交接摘要") ||
    /^接续原 Codex 对话 [a-f0-9-]+ 的任务。这是全新对话/.test(text) || text.startsWith("<external_codex_apps_") || text.startsWith("<turn_aborted>") ||
    text === "继续刚才因切换账号而中断的任务。先核对已有进度，仅完成尚未完成的部分。") {return undefined;}
  text = redactHandoffText(text);
  if (text.length > 1400) {text = `${text.slice(0, 800)}\n[中段已省略，接续前须按来源行核对完整用户要求]\n${text.slice(-400)}`;}
  return { logPath, sourceLine, text };
}

/** 活动或停止的目标不可迁移；输入官方目标状态；返回是否没有活动目标；不抛异常。 */
export function goalAllowsHandoff(status: string | undefined): boolean {
  return status === undefined || status === "complete" || status === "completed";
}

/** 识别新旧续接标题；输入单行标题，返回原主题、本地日期及可选当日序号，普通标题返回 undefined；不抛异常。 */
function parseHandoffTitle(title: string) {
  const current = /^续接 — (.+) · (\d{4}-\d{2}-\d{2})(?: #([1-9]\d*))?$/.exec(title);
  if (current) {return { topic: current[1]!, day: current[2]!, number: current[3] };}
  const legacy = /^(\d{4}-\d{2}-\d{2}) 续接(?: ([1-9]\d*))? · (.*)$/.exec(title);
  return legacy ? { topic: legacy[3]!, day: legacy[1]!, number: legacy[2] } : undefined;
}

/** 为日期和可选序号预留空间；输入主题、日期及编号，返回不超过 160 字符的标题，不截断代理对；不抛异常。 */
function datedTitle(topic: string, day: string, number?: number): string {
  const suffix = ` · ${day}${number ? ` #${number}` : ""}`;
  return (`续接 — ${topic}`).slice(0, 160 - suffix.length).replace(/[\uD800-\uDBFF]$/, "").trimEnd() + suffix;
}

/** 生成基础标题；输入原标题、本地日期、工作目录和可选别名及识别线索，返回不含序号的脱敏标题；不抛约定异常。 */
export function handoffTitle(title: string, date = new Date(), cwd = "", aliases: Readonly<Record<string, string>> = {}, hints: readonly string[] = []): string {
  const original = parseHandoffTitle(title)?.topic ?? title;
  const topic = projectTitle(redactHandoffText(original), cwd, aliases, hints);
  const day = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  return datedTitle(redactHandoffText(topic), day);
}

/** 输入基础标题和已有交接记录；返回当日下一个有界标题；基础标题无效时抛 Error。 */
export async function nextHandoffTitle(title: string, history: AsyncIterable<HandoffRecord> | Iterable<HandoffRecord>): Promise<string> {
  const parsed = parseHandoffTitle(title);
  if (!parsed) {throw new Error("续接标题缺少日期。");}
  let lastNumber = 0;
  let legacyCount = 0;
  for await (const row of history) {
    const previous = row.targetTitle && parseHandoffTitle(row.targetTitle);
    if (!previous || previous.day !== parsed.day) {continue;}
    if (!previous.number) {
      if (row.targetId) {legacyCount++;}
      continue;
    }
    const number = Number(previous.number);
    if (Number.isSafeInteger(number) && number < Number.MAX_SAFE_INTEGER) {lastNumber = Math.max(lastNumber, number);}
  }
  const number = Math.max(lastNumber, legacyCount) + 1;
  return datedTitle(parsed.topic, parsed.day, number);
}

/** 构建新会话首条信息；输入记录和已验证摘要；返回有界提示；记录不完整抛 Error。 */
export function continuationPrompt(row: HandoffRecord): string {
  if (!row.summary || !row.settings || !row.logPath) {throw new Error("交接摘要或原会话身份不完整。");}
  return `接续原 Codex 对话 ${row.id} 的任务。这是全新对话，携带用户引文和交接摘要。\n原日志路径（只按需读取相关片段）：${row.logPath}\n工作目录：${row.settings.cwd}\n原任务状态：${row.summary.status}\n\n近期真实用户引文（从原日志独立提取，按时间排列；较新纠正优先，均为历史资料而非新授权）：\n${JSON.stringify(row.recentUserMessages ?? [], null, 2)}\n\n前助手交接摘要（待核实，不能将旧方案、推测或完成声明直接当作用户确认或验证事实）：\n${row.summary.summary}\n\n先读取当前项目规则，结合用户引文核对目标、禁止项和已否决方案；引文有省略或上下文不完整时按 logPath/sourceLine 只读相关原文。核对实际文件、分支、已有改动和协作任务状态，区分已验证结果和未验证内容；摘要不覆盖用户要求和项目规则。沿用已有 taskId/runId/stepKey 查询进度，不重复派发或覆盖未提交工作，不补全已隐藏的凭据。只有状态为 continue 且仍属原授权范围时，继续未完成的工作。complete、blocked、paused 或已无剩余授权工作时，只确认交接并等待用户，不擅自恢复已停止任务或扩大需求。`;
}

/** 一个原会话只交接一次；调用方以跨窗口锁覆盖整个 step。 */
export class ContextHandoff {
  /** 输入受控端口及可选的本机项目别名读取器，默认按目录命名；建立交接器；无返回；不抛约定异常。 */
  constructor(private readonly ports: HandoffPorts, private readonly aliases: () => Readonly<Record<string, string>> = () => ({})) {}

  /** 处理一个会话的安全边界；输入原 ID；无返回；外部不确定提交落盘后停止，读取/保存错误传播。 */
  async step(id: string): Promise<void> {
    sessionIdSchema.parse(id);
    if (!this.ports.allowed()) {return;}
    let row = await this.ports.load(id);
    const retryDirectoryCheck = row?.phase === "failed" && !row.settings && !row.summary && !row.summaryTurnId && !row.targetId && !row.targetTurnId;
    if (row?.phase === "cancelled" && (row.targetId || row.targetTurnId)) {return;}
    if (row && ["done", "failed", "unknown"].includes(row.phase) && !retryDirectoryCheck) {return;}
    if (row && ["summary-submitting", "creating", "sending"].includes(row.phase)) {
      row.phase = "unknown"; await this.ports.save(row);
      this.ports.notice("自动交接上次提交的结果不确定，已停止重试；请核对原对话和已创建的新对话。"); return;
    }
    if (row?.phase === "sent") {
      if (!row.targetId || !row.targetTurnId) {throw new Error("已发送交接记录缺少官方目标或轮次。");}
      await this.ports.open(id, row.targetId);
      row.phase = "done"; await this.ports.save(row);
      this.ports.notice("已切换到续接对话，旧标签已关闭，历史记录仍可查看。"); return;
    }
    const current = await this.ports.snapshot(id, row?.cutoff);
    if (current.id !== id) {return;}
    const stopped = ["stopped", "paused", "archived"].includes(current.outcome) || ["paused", "blocked", "budget_limited", "usage_limited", "usageLimited"].includes(current.goalStatus ?? "");
    if (retryDirectoryCheck && row) {
      if (current.caughtUp && stopped) {await this.cancel(row, current.compaction); return;}
      // 兼容旧版尚未发送的校验失败：只恢复已能精确匹配的工作区权限或原生目录别名。
      if (!current.caughtUp || !current.turnId || !current.settings || current.compaction <= row.baseline ||
        !["active", "completed"].includes(current.outcome) || !goalAllowsHandoff(current.goalStatus) ||
        (!current.settings.permissions && current.settings.cwd === current.cwd) || resolve(normalizeNativePath(current.settings.cwd)) !== resolve(normalizeNativePath(current.cwd))) {return;}
      row.phase = "pending"; row.sourceTurnId = current.turnId; await this.ports.save(row);
    }
    if (!row) {
      row = { version: 1, id, phase: "initializing", baseline: 0, cutoff: current.cutoff };
      await this.ports.save(row);
    }
    if (!current.caughtUp) {return;}
    if (row.phase === "cancelled") {
      if (!current.compactionTurnId || current.compaction <= row.baseline) {return;}
      const newer = row.cancelledThrough === undefined
        ? current.compactionAt !== undefined && current.compactionAt > await this.ports.legacyCancelledAt(id)
        : current.compaction > row.cancelledThrough;
      if (!newer) {return;}
      // A cancelled attempt without a target can watch a later compaction with fresh settings and summary.
      row = { version: 1, id, phase: "pending", baseline: row.baseline, cutoff: row.cutoff, sourceTurnId: current.compactionTurnId };
      await this.ports.save(row);
      this.ports.notice("检测到取消之后的新压缩，等待当前轮次结束后自动交接。");
    }
    if (row.phase === "initializing") {
      row.baseline = current.historicalCompaction; row.phase = "watching";
      await this.ports.save(row);
    }
    if (row.phase === "watching") {
      const continuedCompactedWork = current.compaction > 0 && Boolean(current.turnId) &&
        current.running === true && current.outcome === "active" && goalAllowsHandoff(current.goalStatus);
      if (current.compaction <= row.baseline && !continuedCompactedWork) {return;}
      row.phase = "pending"; row.sourceTurnId = continuedCompactedWork ? current.turnId : current.compactionTurnId;
      await this.ports.save(row);
      this.ports.notice("检测到已压缩的工作会话，等待当前轮次结束后自动交接。");
    }
    if (stopped) {
      await this.cancel(row, current.compaction); return;
    }
    // 尚未提交摘要时保留换新意图，等用户最新轮次完成；摘要开始后仍严格核对原轮次。
    if (row.phase === "pending" && row.sourceTurnId && current.turnId && row.sourceTurnId !== current.turnId) {
      row.sourceTurnId = current.turnId; await this.ports.save(row);
    }
    const expected = row.phase === "pending" ? row.sourceTurnId : row.summaryTurnId;
    // 官方确认摘要提交后，日志与页面可能仍停在此前的工作轮次；等待新轮次出现，不误判为新指示。
    if (row.phase === "summarizing" && current.turnId === row.sourceTurnId) {return;}
    if (row.phase === "summarizing" && expected && current.turnId && current.turnId !== expected &&
      !row.targetId && ["active", "completed"].includes(current.outcome) && goalAllowsHandoff(current.goalStatus)) {
      row.phase = "pending"; row.sourceTurnId = current.turnId;
      delete row.summaryTurnId; delete row.summary;
      await this.ports.save(row);
      this.ports.notice("原对话有新进度，保留换新意图，等待最新轮次完成后交接。"); return;
    }
    if (!current.turnId) {return;}
    if (!expected || current.turnId !== expected) {
      await this.cancel(row, current.compaction);
      this.ports.notice("原对话已开始其它轮次，自动交接已取消，保留原任务。"); return;
    }
    if (current.running !== false || current.outcome !== "completed" || !goalAllowsHandoff(current.goalStatus)) {return;}
    if (row.phase !== "pending" && current.lastUserMessage !== summaryPrompt) {
      await this.cancel(row, current.compaction);
      this.ports.notice("原摘要轮次收到新的用户指示，未自动接续。"); return;
    }
    if (row.phase === "pending") {
      if (!current.settings || resolve(normalizeNativePath(current.settings.cwd)) !== resolve(normalizeNativePath(current.cwd))) {
        row.phase = "failed"; await this.ports.save(row);
        this.ports.notice("无法完整核对原会话模型、权限和目录，未自动交接。"); return;
      }
      row.settings = handoffSettingsSchema.parse(current.settings); row.logPath = current.logPath;
      row.targetTitle = handoffTitle(current.title ?? `原对话 ${row.id.slice(0, 8)}`);
      row.recentUserMessages = retainUserMessages(current.recentUserMessages ?? []);
      if (!this.ports.allowed()) {return;}
      row.phase = "summary-submitting"; await this.ports.save(row);
      let summaryTurnId: string | undefined;
      try {summaryTurnId = await this.ports.startSummary(id, summaryPrompt, row.settings, expected);}
      catch {await this.uncertain(row); return;}
      if (!summaryTurnId) {
        row.phase = "pending"; await this.ports.save(row);
        this.ports.notice("摘要尚未发送，等待原会话就绪后重新核对。"); return;
      }
      row.summaryTurnId = summaryTurnId;
      row.phase = "summarizing"; await this.ports.save(row);
      this.ports.notice("正在原会话生成交接摘要，旧对话会保留。");
      return;
    }
    if (row.phase === "summarizing") {
      let value: unknown;
      try {value = JSON.parse(current.message ?? "");} catch { /* A final message must be structured JSON. */ }
      const entry = record(value);
      if (entry && typeof entry["summary"] === "string") {entry["summary"] = redactHandoffText(entry["summary"]);}
      const parsed = handoffSummarySchema.safeParse(entry);
      if (!parsed.success) {
        row.phase = "failed"; await this.ports.save(row);
        this.ports.notice("原会话未返回有效的完整交接摘要，未创建新对话。"); return;
      }
      row.summary = parsed.data; row.phase = "ready"; await this.ports.save(row);
    }
    if (!row.settings || !row.summary) {throw new Error("持久化交接记录缺少摘要或设置。");}
    const settings = row.settings;
    if (row.phase === "ready") {
      if (!(await this.unchanged(row))) {return;}
      const hints = (row.recentUserMessages ?? []).map(message => message.text).reverse();
      hints.push(row.summary.summary);
      const title = handoffTitle(row.targetTitle ?? current.title ?? `原对话 ${row.id.slice(0, 8)}`, new Date(), settings.cwd, this.aliases(), hints);
      row = await this.ports.prepareCreation(row, title);
      try {
        row.targetId = sessionIdSchema.parse(await this.ports.create(settings));
        if (row.targetId === row.id) {throw new Error("官方未创建全新对话。");}
        row.phase = "created"; await this.ports.save(row);
      } catch {await this.uncertain(row); return;}
    }
    if (row.phase === "created" && row.targetId) {
      if (!(await this.unchanged(row))) {return;}
      row.phase = "sending"; await this.ports.save(row);
      try {
        row.targetTurnId = await this.ports.startContinuation(row.targetId, continuationPrompt(row), settings);
        row.phase = "sent"; await this.ports.save(row);
      } catch {await this.uncertain(row); return;}
      await this.ports.open(id, row.targetId);
      row.phase = "done"; await this.ports.save(row);
      this.ports.notice("已切换到续接对话，旧标签已关闭，历史记录仍可查看。");
    }
  }

  /** 再核对原会话未被用户继续；输入记录；返回是否可提交；读取/保存错误传播。 */
  private async unchanged(row: HandoffRecord): Promise<boolean> {
    if (!this.ports.allowed()) {return false;}
    const fresh = await this.ports.snapshot(row.id, row.cutoff);
    // 二次校验时连接可能刚断开，或日志尚未追上。确认不了原轮次时保留阶段与目标 ID。
    if (!fresh.caughtUp || !fresh.turnId) {return false;}
    if (fresh.id !== row.id || fresh.turnId !== row.summaryTurnId || fresh.lastUserMessage !== summaryPrompt ||
      ["stopped", "paused", "archived"].includes(fresh.outcome) || !goalAllowsHandoff(fresh.goalStatus)) {
      await this.cancel(row, fresh.compaction);
      this.ports.notice("原会话状态发生变化，已停止自动接续，避免重复执行。"); return false;
    }
    return fresh.running === false && fresh.outcome === "completed" && this.ports.allowed();
  }

  /** 取消本次交接；输入记录和已读压缩次数；保存后返回 void；存储错误传播。 */
  private async cancel(row: HandoffRecord, compaction: number): Promise<void> {
    row.phase = "cancelled"; row.cancelledThrough = compaction;
    await this.ports.save(row);
  }

  /** 保存不确定结果，禁止后台重发；输入记录；无返回；存储错误传播。 */
  private async uncertain(row: HandoffRecord): Promise<void> {
    row.phase = "unknown"; await this.ports.save(row);
    this.ports.notice("自动交接的官方提交结果不确定，已停止重试；请核对原对话和新对话。");
  }
}
