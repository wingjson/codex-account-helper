import { open, realpath } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { isAbsolute, join, relative, sep } from "node:path";
import { record } from "./models";
import { LargeCompaction } from "./largeCompaction";
import { captureUserMessage, handoffSettingsSchema, retainUserMessages, type HandoffSettings, type HandoffUserMessage } from "./contextHandoff";

export interface JournalSnapshot {
  /** 完整行已读到此刻文件末尾。 */ caughtUp: boolean;
  /** 已落盘的完成压缩次数。 */ compaction: number;
  /** 固定初始边界之前的完成压缩次数。 */ historicalCompaction: number;
  /** 固定初始观察字节边界。 */ cutoff: number;
  /** 最近压缩时的原轮次。 */ compactionTurnId?: string;
  /** 最近压缩在官方日志中的时间，单位为 Unix 毫秒。 */ compactionAt?: number;
  /** 当前日志最后轮次。 */ turnId?: string;
  /** 最后轮次完成时的最后回复。 */ message?: string;
  /** 最后收到的用户消息，防止同轮 steer 混入摘要。 */ lastUserMessage?: string;
  /** 与摘要和自动提示分离的近期真实用户引文。 */ recentUserMessages: HandoffUserMessage[];
  /** 可精确继承的实际设置；未知结构时缺失。 */ settings?: HandoffSettings;
}
interface JournalCursor extends JournalSnapshot {
  /** 已消费字节位置。 */ offset: number;
  /** 已读完整行数，包含空行，用于定位原始用户事件。 */ line: number;
  /** 已核实处于官方目录内的原始日志路径。 */ logPath: string;
  /** 尚未形成完整行的原始 UTF-8 字节。 */ pending: Buffer;
  /** 超大行跨块校验期间的解析器，遇到换行后释放。 */ largeLine?: LargeCompaction;
  /** 打开文件的身份，避免同路径替换后混合日志。 */ identity: string;
  /** 会话元信息中的模型供应商。 */ modelProvider?: string;
  /** 已遇到无法核对的完整日志，禁止在后续检查跳过错误。 */ invalid?: boolean;
}

/** 验证官方内置单工作区的实际权限，保留受保护目录和受限网络。 */
function isBuiltinWorkspace(value: Record<string, unknown>): boolean {
  const cwd = value["cwd"], active = record(value["active_permission_profile"]);
  if (typeof cwd !== "string" || !isAbsolute(cwd) || active?.["id"] !== ":workspace" || active["extends"] != null) {return false;}
  const special = (kind: string, access: string) => ({ path: { type: "special", value: { kind } }, access });
  const entries = [special("root", "read"), { path: { type: "path", path: cwd }, access: "write" },
    special("slash_tmp", "write"), special("tmpdir", "write"),
    ...[".git", ".agents", ".codex", ".aws"].map(name => ({
      path: { type: "path", path: join(cwd, name) }, access: "read", missing_path_behavior: "skip",
    }))];
  return isDeepStrictEqual(value["permission_profile"], { type: "managed", file_system: { type: "restricted", entries }, network: "restricted" }) &&
    (value["file_system_sandbox_policy"] === undefined || isDeepStrictEqual(value["file_system_sandbox_policy"], { kind: "restricted", entries }));
}

/** 将 rollout 的真实有效设置映射到已安装 app-server 协议；输入轮次和供应商；未知策略返回 undefined，不抛约定异常。 */
function settingsFromContext(value: Record<string, unknown>, modelProvider?: string): HandoffSettings | undefined {
  const collaboration = record(value["collaboration_mode"]);
  if (collaboration && collaboration["mode"] !== "default") {return undefined;}
  const profile = record(value["permission_profile"]);
  const workspace = profile?.["type"] === "managed" && isBuiltinWorkspace(value);
  if (profile && profile["type"] !== "disabled" && !workspace) {return undefined;}
  const sandbox = record(value["sandbox_policy"]);
  if (workspace && (sandbox?.["type"] !== "workspace-write" || sandbox["network_access"] !== false ||
    (sandbox["writable_roots"] !== undefined && !isDeepStrictEqual(sandbox["writable_roots"], [])) ||
    sandbox["exclude_tmpdir_env_var"] === true || sandbox["exclude_slash_tmp"] === true)) {return undefined;}
  let policy: unknown;
  switch (sandbox?.["type"]) {
    case "danger-full-access": policy = { type: "dangerFullAccess" }; break;
    case "read-only": policy = { type: "readOnly", ...(typeof sandbox["network_access"] === "boolean" ? { networkAccess: sandbox["network_access"] } : {}) }; break;
    case "workspace-write": policy = {
      type: "workspaceWrite", writableRoots: workspace ? [] : sandbox["writable_roots"], networkAccess: sandbox["network_access"],
      ...(typeof sandbox["exclude_tmpdir_env_var"] === "boolean" ? { excludeTmpdirEnvVar: sandbox["exclude_tmpdir_env_var"] } : {}),
      ...(typeof sandbox["exclude_slash_tmp"] === "boolean" ? { excludeSlashTmp: sandbox["exclude_slash_tmp"] } : {}),
    }; break;
    default: return undefined;
  }
  const parsed = handoffSettingsSchema.safeParse({
    cwd: value["cwd"], model: value["model"], effort: value["effort"],
    ...(workspace ? { permissions: ":workspace" } : {}),
    approvalPolicy: value["approval_policy"], sandboxPolicy: policy,
    ...(modelProvider ? { modelProvider } : {}),
    ...(value["approvals_reviewer"] !== undefined ? { approvalsReviewer: value["approvals_reviewer"] } : {}),
    disabledPluginIds: value["disabled_plugin_ids"] ?? [],
    ...(value["summary"] !== undefined ? { summary: value["summary"] } : {}),
    ...(typeof value["service_tier"] === "string" ? { serviceTier: value["service_tier"] } : {}),
  });
  return parsed.success ? parsed.data : undefined;
}

/** 增量读取官方日志，只缓存设置和最后回复，不保存完整历史。 */
export class ContextJournal {
  private readonly cursors = new Map<string, JournalCursor>();
  /** 输入官方 home；创建增量读取器；无返回；不抛约定异常。 */
  constructor(private readonly home: string) {}

  /** 有界读取完整 JSONL 行；输入日志路径；返回最新语义状态；越界、换文件、坏行或过大单行抛中文 Error。 */
  async read(file: string, cutoff?: number): Promise<JournalSnapshot> {
    const [home, canonical] = await Promise.all([realpath(this.home), realpath(file)]);
    const rel = relative(home, canonical);
    if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) {throw new Error("交接日志路径超出官方目录。");}
    const handle = await open(canonical, "r");
    try {
      const stat = await handle.stat();
      const identity = `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
      let cursor = this.cursors.get(canonical);
      if (!cursor) {
        if (cutoff !== undefined && cutoff > stat.size) {throw new Error("原会话日志已变化或截断，停止自动交接。");}
        cursor = { offset: 0, line: 0, logPath: canonical, recentUserMessages: [], pending: Buffer.alloc(0), identity, compaction: 0, historicalCompaction: 0, cutoff: cutoff ?? stat.size, caughtUp: false };
        this.cursors.set(canonical, cursor);
      }
      if (cursor.invalid) {throw new Error("原会话日志无法完整核对，停止自动交接。");}
      if (cutoff !== undefined && cutoff !== cursor.cutoff) {throw new Error("交接日志观察边界不一致，未执行。");}
      if (cursor.identity !== identity || stat.size < cursor.offset) {throw new Error("原会话日志已变化或截断，停止自动交接。");}
      const size = Math.min(stat.size - cursor.offset, 2 * 1024 * 1024);
      if (size > 0) {
        const buffer = Buffer.alloc(size);
        const { bytesRead } = await handle.read(buffer, 0, size, cursor.offset);
        cursor.offset += bytesRead;
        const combined = Buffer.concat([cursor.pending, buffer.subarray(0, bytesRead)]);
        let start = 0;
        try {
          for (let end = combined.indexOf(10); end >= 0; end = combined.indexOf(10, start)) {
            const bytes = combined.subarray(start, end);
            if (bytes.length > 16 * 1024 * 1024) {cursor.largeLine ??= new LargeCompaction();}
            const text = cursor.largeLine ? await cursor.largeLine.write(bytes, true) : bytes.toString("utf8").trim();
            delete cursor.largeLine;
            const lineEnd = cursor.offset - combined.length + end + 1;
            cursor.line++;
            if (text) {this.consume(cursor, text, lineEnd <= cursor.cutoff);}
            start = end + 1;
          }
          const tail = combined.subarray(start);
          if (tail.length > 16 * 1024 * 1024) {cursor.largeLine ??= new LargeCompaction();}
          if (cursor.largeLine) {
            await cursor.largeLine.write(tail, false);
            cursor.pending = Buffer.alloc(0);
          } else {cursor.pending = Buffer.from(tail);}
        } catch (error) {
          cursor.invalid = true; cursor.pending = Buffer.alloc(0); delete cursor.largeLine; throw error;
        }
      }
      cursor.caughtUp = cursor.offset === (await handle.stat()).size && cursor.pending.length === 0 && !cursor.largeLine;
      return { caughtUp: cursor.caughtUp, compaction: cursor.compaction, historicalCompaction: cursor.historicalCompaction, cutoff: cursor.cutoff, compactionTurnId: cursor.compactionTurnId, compactionAt: cursor.compactionAt, turnId: cursor.turnId, message: cursor.message, settings: cursor.settings, lastUserMessage: cursor.lastUserMessage, recentUserMessages: retainUserMessages(cursor.recentUserMessages) };
    } finally {await handle.close();}
  }

  /** 吸收一条完整日志；输入缓存及 JSON 行；无返回；坏行抛不含正文的 Error。 */
  private consume(cursor: JournalCursor, text: string, historical: boolean): void {
    let value: unknown;
    try {value = JSON.parse(text);} catch {throw new Error("原会话日志存在无法核对的完整行，未自动交接。");}
    const root = record(value), payload = record(root?.["payload"]);
    if (!payload) {return;}
    if (root?.["type"] === "session_meta") {
      if (typeof payload["model_provider"] === "string") {cursor.modelProvider = payload["model_provider"];}
    } else if (root?.["type"] === "turn_context") {
      const id = payload["turn_id"];
      if (typeof id === "string") {
        if (cursor.turnId !== id) {cursor.message = undefined;}
        cursor.turnId = id;
      }
      cursor.settings = settingsFromContext(payload, cursor.modelProvider);
    } else if (root?.["type"] === "compacted") {
      cursor.compaction++; cursor.compactionTurnId = cursor.turnId;
      const timestamp = root["timestamp"];
      const at = typeof timestamp === "string" ? Date.parse(timestamp) : NaN;
      cursor.compactionAt = Number.isFinite(at) ? at : undefined;
      if (historical) {cursor.historicalCompaction++;}
    } else if (root?.["type"] === "event_msg") {
      const type = payload["type"], id = payload["turn_id"];
      const legacyMessage = type === "user_message" && typeof payload["message"] === "string" ? payload["message"] : undefined;
      const item = type === "item_completed" ? record(payload["item"]) : undefined;
      if (type === "task_started" && typeof id === "string") {
        cursor.turnId = id; cursor.message = undefined;
      } else if (legacyMessage !== undefined || item?.["type"] === "UserMessage") {
        const content = Array.isArray(item?.["content"]) ? item["content"].map(record) : [];
        const userMessage = legacyMessage ?? content.flatMap(part => part?.["type"] === "text" && typeof part["text"] === "string" ? [part["text"]] : []).join("\n");
        // Non-text steering must invalidate an earlier summary marker even when its text is unchanged.
        cursor.lastUserMessage = content.some(part => part?.["type"] !== "text" || typeof part["text"] !== "string") ? undefined : userMessage;
        const message = captureUserMessage(userMessage, cursor.logPath, cursor.line);
        if (message) {cursor.recentUserMessages = retainUserMessages([...cursor.recentUserMessages, message]);}
      } else if (type === "task_complete" && id === cursor.turnId && typeof payload["last_agent_message"] === "string") {
        cursor.message = payload["last_agent_message"];
      }
    }
  }
}
