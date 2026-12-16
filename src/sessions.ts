import * as vscode from "vscode";
import { createRequire } from "node:module";
import { readdir, open, realpath } from "node:fs/promises";
import { join, relative, isAbsolute, sep, resolve } from "node:path";
import { homedir } from "node:os";
import { normalizeNativePath } from "./utils/nativePaths";
import { waitWithin } from "./utils/concurrency";
import { bridgeViews, windowRecoveryState, waitForWindowSessionReady } from "./bridge";
import { record, type SessionState } from "./models";
import { transcriptState } from "./transcript";
import {
  readNativeCodexSessionRunning,
  startNativeCodexSessionTurn,
  cancelNativeCodexSessionTurn,
  NativeTurnNotSent,
} from "./services/codexNativeSessionStatus";
import { recoveryPrompt } from "../media/official-bridge.cjs";

const SESSION = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
interface Database {
  prepare(sql: string): {
    get(...params: string[]): unknown;
    all(...params: string[]): unknown[];
    iterate(...params: string[]): Iterable<unknown>;
  };
  close(): void;
}
// Node 22 的内置 SQLite；上游同样依赖它。边界声明是因为项目沿用的 @types/node 20 尚无该内置模块。
const sqlite = createRequire(__filename)("node:sqlite") as {
  DatabaseSync: new (path: string, options: { readOnly: boolean }) => Database;
};

/** 解析现有官方 home；无参数；返回绝对路径；不抛约定异常。 */
export function codexHome(): string {
  return resolve(
    process.env["CODEX_HOME"]?.trim().replace(/^['"]|['"]$/g, "") ??
      join(homedir(), ".codex"),
  );
}

/** 读取当前窗口的官方会话标签；无参数；返回去重 session ID；不抛约定异常。 */
export function openSessionIds(): string[] {
  return [
    ...new Set(
      vscode.window.tabGroups.all
        .flatMap((group) => group.tabs)
        .flatMap((tab) => {
          const input = tab.input as
            { viewType?: string; uri?: vscode.Uri } | undefined;
          const uri = input?.uri;
          if (
            input?.viewType !== "chatgpt.conversationEditor" ||
            uri?.scheme !== "openai-codex" ||
            uri.authority !== "route"
          ) {
            return [];
          }
          const id = uri.path.replace(/^\/local\//, "");
          return SESSION.test(id) ? [id.toLowerCase()] : [];
        }),
    ),
  ];
}

/** 执行恢复仅采集本窗口有明确 URI 的会话；无输入；返回 ID；不扫描同目录其它窗口的历史任务。 */
export async function discoverSessionIds(): Promise<string[]> {
  const views = await bridgeViews();
  return [
    ...new Set(
      views.flatMap((view) => {
        const id = view.path?.replace(/^\/local\//, "") ?? "";
        return SESSION.test(id) ? [id] : [];
      }),
    ),
  ];
}

/** 按当前库拥有的列读取主对话。兼容只有首条消息和更新时间的旧库，查询错误向上传播。 */
function historyRows(db: Database): Iterable<unknown> {
  const columns = new Set(db.prepare("PRAGMA table_info(threads)").all().map(row => record(row)?.["name"]));
  const name = columns.has("name") ? "name" : "NULL";
  const filters = ["archived = 0"];
  if (columns.has("source")) {
    filters.push("source IS NOT 'exec' AND COALESCE(source, '') NOT LIKE '%subagent%'");
  }
  if (columns.has("thread_source")) {
    filters.push("COALESCE(thread_source, '') NOT IN ('subagent', 'guardian_review')");
  }
  // 元数据更新也会改 updated_at，优先使用对话本身的最近活动时间。
  const times = ["recency_at_ms", "recency_at", "updated_at_ms", "updated_at", "created_at_ms", "created_at"]
    .filter(key => columns.has(key))
    .map(key => "NULLIF(" + key + ", 0)" + (key.endsWith("_ms") ? "" : " * 1000"));
  const activity = times.length ? `COALESCE(${times.join(", ")}, 0)` : "0";
  return db.prepare(`SELECT id, cwd, ${name} AS name, substr(title, 1, 161) AS title,
    ${activity} AS active_ms FROM threads
    WHERE ${filters.join(" AND ")} ORDER BY active_ms DESC, id DESC`).iterate();
}

/** 优先使用官方名称，旧库退回首行。没有可读标题时返回占位名，不抛异常。 */
function historyTitle(name: unknown, firstMessage: unknown): string {
  for (const value of [name, firstMessage]) {
    if (typeof value !== "string") {continue;}
    const text = value.trim().split(/\r?\n/, 1)[0];
    if (!text || SESSION.test(text)) {continue;}
    if (/^接续原 Codex 对话 [a-f0-9-]+ 的任务/i.test(text)) {
      return "续接对话";
    }
    return text.length > 160 ? text.slice(0, 160) + "…" : text;
  }
  return "未命名对话";
}

/** 将活动时间与打开列表时的时间（毫秒）比较，用本地时钟显示精确时间。无效值显示未知，不抛异常。 */
function historyTime(active: unknown, now: number, clock: Intl.DateTimeFormat): string {
  if (typeof active !== "number" || active <= 0 || !Number.isFinite(new Date(active).getTime())) {return "时间未知";}
  const stamp = clock.format(active).replaceAll("/", "-");
  if (active > now) {return stamp;}
  const minutes = Math.floor((now - active) / 60000);
  const age = minutes < 1 ? "刚刚" : minutes < 60 ? `${minutes}m`
    : minutes < 1440 ? `${Math.floor(minutes / 60)}h` : `${Math.floor(minutes / 1440)}d`;
  return `${age} · ${stamp}`;
}

/** 历史浏览跨项目，恢复任务限定当前工作区。按最近活动排序，limit 默认不限，数据库错误传播。 */
export async function recentSessions(scope: "all" | "workspace", limit = Infinity): Promise<
  { id: string; title: string; description: string }[]
> {
  const home = codexHome();
  const names = (await readdir(home).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") {return [];}
    throw error;
  }))
    .filter((name) => /^state_[0-9]+\.sqlite$/.test(name))
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  if (!names[0]) {
    return [];
  }
  const db = new sqlite.DatabaseSync(join(home, names[0]), { readOnly: true });
  try {
    const roots = scope === "all" ? [] : (vscode.workspace.workspaceFolders ?? [])
      .map(folder => resolve(normalizeNativePath(folder.uri.fsPath)));
    const clock = new Intl.DateTimeFormat("zh-CN", {
      year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
    });
    const now = Date.now();
    const seen = new Map<string, number>();
    const choices = [];
    for (const value of historyRows(db)) {
      if (choices.length >= limit) {break;}
      const row = record(value);
      const id = row?.["id"], cwd = row?.["cwd"];
      if (typeof id !== "string" || !SESSION.test(id) || typeof cwd !== "string") {continue;}
      const directory = resolve(normalizeNativePath(cwd));
      if (roots.length && !roots.some(root => {
        const child = relative(root, directory);
        return child !== ".." && !child.startsWith(".." + sep) && !isAbsolute(child);
      })) {continue;}
      const title = historyTitle(row?.["name"], row?.["title"]);
      const time = historyTime(row?.["active_ms"], now, clock);
      const key = title + "\n" + time;
      const index = (seen.get(key) ?? 0) + 1;
      seen.set(key, index);
      choices.push({ id, title, description: index === 1 ? time : `${time} · ${index}` });
    }
    return choices;
  } finally {
    db.close();
  }
}

/** 读取指定官方数据库；输入 home/文件前缀/SQL/参数；返回一行；不存在返回 undefined，数据库错误传播。 */
async function query(
  home: string,
  prefix: string,
  sql: string,
  id: string,
): Promise<Record<string, unknown> | undefined> {
  const files = (await readdir(home))
    .filter((file) => new RegExp(`^${prefix}_[0-9]+\\.sqlite$`).test(file))
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  const file = files[0];
  if (!file) {
    return undefined;
  }
  const db = new sqlite.DatabaseSync(join(home, file), { readOnly: true });
  try {
    return record(db.prepare(sql).get(id));
  } finally {
    db.close();
  }
}

/** 读取精确会话的历史标题；输入官方 UUID；返回非空标题，记录缺失时为 undefined；ID 或数据库错误传播。 */
export async function sessionTitle(id: string): Promise<string | undefined> {
  if (!SESSION.test(id)) {throw new Error("会话标识无效。");}
  const row = await query(codexHome(), "state", "SELECT COALESCE(NULLIF(TRIM(name), ''), title) AS title FROM threads WHERE id = ?", id);
  const title = row?.["title"];
  return typeof title === "string" && title.trim() ? title.trim() : undefined;
}

/** 有界读取会话日志尾部；输入官方 home/日志路径；返回事件状态；目录越界或读取失败抛错误。 */
async function journal(
  home: string,
  file: string,
): Promise<
  Pick<SessionState, "outcome" | "turnId" | "quotaLimited" | "quotaLimitedAt" | "lastEventAt">
> {
  const canonicalHome = await realpath(home);
  const canonical = await realpath(file);
  const rel = relative(canonicalHome, canonical);
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) {
    throw new Error("会话日志路径超出官方目录。");
  }
  const handle = await open(canonical, "r");
  try {
    const info = await handle.stat();
    const start = Math.max(0, info.size - 2 * 1024 * 1024);
    const buffer = Buffer.alloc(info.size - start);
    await handle.read(buffer, 0, buffer.length, start);
    let text = buffer.toString("utf8");
    if (start) {
      text = text.slice(text.indexOf("\n") + 1);
    }
    return transcriptState(text);
  } finally {
    await handle.close();
  }
}

/** 同时核对数据库、日志和官方 IPC；输入 session ID；返回可恢复状态；无法核实时抛中文 Error。 */
export async function readSessionState(id: string, readRunning?: (home: string, id: string, file: string) => Promise<boolean | undefined>): Promise<SessionState> {
  if (!SESSION.test(id)) {
    throw new Error("会话标识无效。");
  }
  const home = codexHome();
  const row = await query(
    home,
    "state",
    "SELECT rollout_path, cwd, source, archived FROM threads WHERE id = ?",
    id,
  );
  if (!row) {
    return { outcome: "unknown" };
  }
  if (row["archived"] || String(row["source"]).includes("subagent")) {
    return { outcome: "archived", running: false };
  }
  if (typeof row["rollout_path"] !== "string") {
    return { outcome: "unknown" };
  }
  const state = await journal(home, row["rollout_path"]);
  const terminalTurnId = ["completed", "interrupted", "stopped"].includes(state.outcome) ? state.turnId : undefined;
  const current = readRunning ? undefined : await windowRecoveryState(id, row["rollout_path"], terminalTurnId);
  const cwd = typeof row["cwd"] === "string" ? row["cwd"] : undefined;
  // 重启时窗口和日志可能先后更新。双方都给出轮次却不一致时，无法确认哪一轮仍可恢复。
  if (current && state.turnId && state.turnId !== current.turnId) {
    return {outcome: "unknown", rolloutPath: row["rollout_path"], cwd};
  }
  if (current?.historyOnly) {
    const agrees = current.turnStatus === "completed" ? state.outcome === "completed" :
      current.turnStatus === "failed" ? state.outcome === "interrupted" :
      state.outcome === "stopped" || (state.outcome === "interrupted" && state.quotaLimited);
    if (!agrees || await readNativeCodexSessionRunning(home, id) === true) {
      return {outcome: "unknown", rolloutPath: row["rollout_path"], cwd};
    }
  }
  const running = current?.running ?? (readRunning ? await readRunning(home, id, row["rollout_path"]) : await readNativeCodexSessionRunning(home, id));
  const goal = await query(
    home,
    "goals",
    "SELECT status FROM thread_goals WHERE thread_id = ?",
    id,
  );
  const goalStatus =
    typeof goal?.["status"] === "string" ? goal["status"] : undefined;
  let outcome = state.outcome;
  if (current) {
    // 重载后官方会把失去执行进程的轮次标为 interrupted。原日志中同一轮仍未结束才视为中断。
    const lostRunningTurn = state.outcome === "active" && state.turnId === current.turnId && !current.running;
    if (!state.turnId) {
      state.quotaLimited = false; state.quotaLimitedAt = undefined;
    }
    state.turnId = current.turnId;
    outcome = current.turnStatus === "completed" ? "completed" : current.turnStatus === "failed" ? "interrupted" :
      current.turnStatus === "interrupted" ? (state.quotaLimited || lostRunningTurn ? "interrupted" : "stopped") : "active";
  }
  if (
    goalStatus &&
    ["paused", "complete", "completed", "blocked", "budget_limited"].includes(
      goalStatus,
    )
  ) {
    outcome = goalStatus === "paused" ? "paused" : "completed";
  } else if (
    goalStatus &&
    ["active", "usage_limited", "usageLimited"].includes(goalStatus) &&
    outcome !== "stopped" &&
    running !== true
  ) {
    outcome = "interrupted";
  }
  if (running === true) {
    outcome = "active";
  } else if (outcome === "active" && running === false) {
    outcome = "interrupted";
  }
  return {
    ...state,
    rolloutPath: row["rollout_path"],
    outcome,
    running,
    cwd,
    goalStatus,
  };
}

/** 仅打开所选历史对话；输入官方会话 UUID 及可选分栏；完成返回 void，标识无效或编辑器不可用时抛错。 */
export async function openHistoryEditor(id: string, column?: number): Promise<void> {
  if (!SESSION.test(id)) {throw new Error("会话标识无效。");}
  await vscode.commands.executeCommand("vscode.openWith",
    vscode.Uri.file(`/local/${id}`).with({ scheme: "openai-codex", authority: "route" }),
    "chatgpt.conversationEditor",
    { preview: false, preserveFocus: false, ...(column ? { viewColumn: column } : {}) });
}

/** 打开原官方会话并等待运行就绪；输入 session ID；返回 void；官方插件缺失或未就绪抛中文 Error。 */
export async function openSession(
  id: string,
  options: { column?: number } = {},
): Promise<void> {
  if (!SESSION.test(id)) {
    throw new Error("会话标识无效。");
  }
  const official = vscode.extensions.getExtension("openai.chatgpt");
  if (!official) {
    throw new Error("请先安装并启用官方 Codex 插件。");
  }
  await official.activate();
  // 官方面板内直接定位，避免关闭标签导致 VS Code 合并空分栏。
  const operation = async (): Promise<void> => {
    const existing = await vscode.commands.executeCommand<boolean>(
      "codexAccountHelper.bridge",
      { action: "editor", id, column: options.column ?? 1 },
    );
    if (!existing) {
      await openHistoryEditor(id, options.column);
    }
  };
  await waitWithin(
    operation(),
    40000,
    "官方打开原会话超时，记录已保留；请使用助手的整窗重载流程。",
  );
  const deadline = Date.now() + 120000;
  let visibleRoute = false;
  while (Date.now() < deadline) {
    if (
      (await bridgeViews()).some(
        (view) =>
          view.surface === "editor" &&
          view.path === `/local/${id}` &&
          view.composerReady === true &&
          view.column === (options.column ?? 1),
      )
    ) {
      visibleRoute = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  if (!visibleRoute) {
    throw new Error("原 Codex 编辑器页面或输入框尚未就绪，恢复记录已保留。");
  }
  await sessionReady(id);
}

/** 页面已按原位置打开后等待官方运行就绪，不另建编辑区；输入会话 ID；返回 void；超时抛中文错误。 */
export async function sessionReady(id: string): Promise<void> {
  if (!(await waitForWindowSessionReady(id))) {
    throw new Error("原会话尚未就绪，任务记录已保留。");
  }
}

/** 暂停本窗口准确的旧轮次；输入会话与已核对状态；官方确认暂停返回 true，自然完成或未提交返回 false；提交结果不明抛 Error。 */
export async function pauseSession(id: string, state: SessionState): Promise<boolean> {
  if (!state.turnId) {throw new NativeTurnNotSent("无法确认原任务轮次，未暂停。");}
  if (state.rolloutPath && await windowRecoveryState(id, state.rolloutPath)) {
    const result = record(await vscode.commands.executeCommand<unknown>("codexAccountHelper.bridge", {
      action: "pause-recovery-turn", id, expectedTurnId: state.turnId, rolloutPath: state.rolloutPath,
      pauseGoal: state.goalStatus === "active",
    }));
    if (result?.["notSent"] === true || result?.["settled"] === true) {return false;}
    if (result?.["paused"] !== true) {throw new Error("官方未确认原任务暂停，记录已保留。");}
    return true;
  }
  return cancelNativeCodexSessionTurn(codexHome(), id, state.turnId);
}

/** 经原官方 owner 继续任务；输入原会话/状态/确认回调；返回是否发送；不确定或拒绝抛 Error，不另起后台写入者。 */
export async function continueSession(
  id: string,
  state: SessionState,
  accepted: (turnId: string) => void,
): Promise<boolean> {
  if (state.rolloutPath && await windowRecoveryState(id, state.rolloutPath)) {
    const result = record(await vscode.commands.executeCommand<unknown>("codexAccountHelper.bridge", {
      action: "resume-recovery-turn", id, expectedTurnId: state.turnId, rolloutPath: state.rolloutPath,
      resumeGoal: state.goalStatus === "paused",
    }));
    if (result?.["notSent"] === true) {throw new NativeTurnNotSent("原任务状态或页面尚未就绪，未发送继续。");}
    const turn = record(result?.["turn"]);
    if (typeof turn?.["id"] !== "string" || !turn["id"].trim()) {throw new Error("官方未确认新的任务轮次，发送结果尚未确认。");}
    accepted(turn["id"]); return true;
  }
  const input = state.goalStatus
    ? []
    : [
        {
          type: "text",
          text: recoveryPrompt,
          text_elements: [],
        },
      ];
  return startNativeCodexSessionTurn(
    codexHome(),
    id,
    { threadId: id, input, ...(state.cwd ? { cwd: state.cwd } : {}) },
    undefined,
    accepted,
  );
}
