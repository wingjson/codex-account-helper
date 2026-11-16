import * as vscode from "vscode";
import { createRequire } from "node:module";
import { readdir, open, realpath } from "node:fs/promises";
import { join, relative, isAbsolute, sep, resolve } from "node:path";
import { homedir } from "node:os";
import { waitWithin } from "./utils/concurrency";
import { bridgeViews } from "./bridge";
import { record, type SessionState } from "./models";
import { transcriptState } from "./transcript";
import {
  readNativeCodexSessionRunning,
  startNativeCodexSessionTurn,
  waitForNativeCodexSessionReady,
} from "./services/codexNativeSessionStatus";

const SESSION = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
interface Database {
  prepare(sql: string): {
    get(...params: string[]): unknown;
    all(...params: string[]): unknown[];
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
/** 供用户首次手动绑定原任务；无输入；返回当前目录最近 40 个可选会话；数据库错误传播。 */
export async function recentSessions(): Promise<
  { id: string; title: string }[]
> {
  const home = codexHome();
  const names = (await readdir(home))
    .filter((name) => /^state_[0-9]+\.sqlite$/.test(name))
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  if (!names[0]) {
    return [];
  }
  const db = new sqlite.DatabaseSync(join(home, names[0]), { readOnly: true });
  try {
    const roots = (vscode.workspace.workspaceFolders ?? []).map((folder) =>
      resolve(folder.uri.fsPath).toLowerCase(),
    );
    return db
      .prepare(
        "SELECT id, cwd, title FROM threads WHERE archived = 0 ORDER BY updated_at DESC LIMIT 40",
      )
      .all()
      .flatMap((value) => {
        const row = record(value);
        const id = row?.["id"];
        const cwd = row?.["cwd"];
        const title = row?.["title"];
        if (
          typeof id !== "string" ||
          !SESSION.test(id) ||
          typeof cwd !== "string"
        ) {
          return [];
        }
        const normalized = resolve(cwd).toLowerCase();
        return !roots.length ||
          roots.some(
            (root) => normalized === root || normalized.startsWith(root + sep),
          )
          ? [
              {
                id,
                title: typeof title === "string" && title.trim() ? title : id,
              },
            ]
          : [];
      });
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
export async function readSessionState(id: string): Promise<SessionState> {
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
  const running = await readNativeCodexSessionRunning(home, id);
  const goal = await query(
    home,
    "goals",
    "SELECT status FROM thread_goals WHERE thread_id = ?",
    id,
  );
  const goalStatus =
    typeof goal?.["status"] === "string" ? goal["status"] : undefined;
  let outcome = state.outcome;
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
    cwd: typeof row["cwd"] === "string" ? row["cwd"] : undefined,
    goalStatus,
  };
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
      await vscode.commands.executeCommand(
        "vscode.openWith",
        vscode.Uri.file(`/local/${id}`).with({
          scheme: "openai-codex",
          authority: "route",
        }),
        "chatgpt.conversationEditor",
        {
          preview: false,
          preserveFocus: false,
          ...(options.column ? { viewColumn: options.column } : {}),
        },
      );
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
  if (
    (await waitForNativeCodexSessionReady(
      codexHome(),
      id,
      undefined,
      40000,
    )) !== true
  ) {
    throw new Error("原 Codex 会话尚未就绪，恢复记录已保留。");
  }
}

/** 页面已按原位置打开后等待官方运行就绪，不另建编辑区；输入会话 ID；返回 void；超时抛中文错误。 */
export async function sessionReady(id: string): Promise<void> {
  if (
    !(await waitForNativeCodexSessionReady(codexHome(), id, undefined, 40000))
  ) {
    throw new Error("原会话尚未就绪，任务记录已保留。");
  }
}

/** 经原官方 owner 继续任务；输入原会话/状态/确认回调；返回是否发送；不确定或拒绝抛 Error，不另起后台写入者。 */
export async function continueSession(
  id: string,
  state: SessionState,
  accepted: (turnId: string) => void,
): Promise<boolean> {
  const input = state.goalStatus
    ? []
    : [
        {
          type: "text",
          text: "继续刚才因切换账号而中断的任务。先核对已有进度，仅完成尚未完成的部分。",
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
