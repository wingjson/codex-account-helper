import * as vscode from "vscode";
import type { Store } from "./store";
import type { SavedView } from "./models";
import { bridgeViews, sidebarSession, codexInUse } from "./bridge";
import { openSession, recentSessions } from "./sessions";
const SESSION = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

/** 释放 VS Code 重载后可能失效的旧 Codex 编辑器；无输入；恢复原布局后返回 void；关闭/布局命令失败传播，调用方保留快照。 */
async function resetEditors(): Promise<void> {
  const tabs = vscode.window.tabGroups.all
    .flatMap((group) => group.tabs)
    .filter((tab) => {
      const input = tab.input;
      return (
        typeof input === "object" &&
        input !== null &&
        "viewType" in input &&
        input.viewType === "chatgpt.conversationEditor"
      );
    });
  if (!tabs.length) {
    return;
  }
  // 批量关闭会合并空分栏；先记录完整布局，重新打开前恢复，普通文件标签不关闭。
  const layout = await vscode.commands.executeCommand<unknown>(
    "vscode.getEditorLayout",
  );
  if (!layout) {
    throw new Error("无法保存编辑器布局，原对话记录已保留。");
  }
  try {
    if (!(await vscode.window.tabGroups.close(tabs, true))) {
      throw new Error("旧 Codex 页面未全部关闭，原对话记录已保留。");
    }
  } finally {
    await vscode.commands.executeCommand("vscode.setEditorLayout", layout);
  }
}

/** 读取实际 Webview 路由，不猜最近任务；输入是否允许跳过未加载页面；返回确认的位置；桥接错误传播，普通模式下加载错误也传播。 */
export async function currentViews(allowIncomplete = false): Promise<SavedView[]> {
  const views = await bridgeViews();
  if (!allowIncomplete && views.some((view) => view.path === undefined)) {
    throw new Error("有 Codex 页面仍在加载，已保留原记录，暂不切号。");
  }
  return views.flatMap((view) => {
    const id = view.path?.replace(/^\/local\//, "") ?? "";
    return SESSION.test(id)
      ? [
          {
            surface: view.surface,
            id,
            column: view.column,
            active: view.active,
          },
        ]
      : [];
  });
}
/** 当前窗口的页面快照；只重新打开页面，不向模型发消息。 */
export class WindowViews {
  /** 本实例本轮准备前的pending状态；undefined表示尚未准备，用于取消时不覆盖历史失败标记。 */
  private preparedFromPending: boolean | undefined;
  /** 同一次重载只释放一次旧页面；加载失败后的重试保留已重新打开的标签。 */
  private resetPerformed = false;
  /** 输入窗口独立存储和键；建立快照管理；无返回；不抛约定异常。 */
  constructor(
    private readonly store: Pick<Store, "views" | "saveViews">,
    private readonly key: string,
  ) {}
  /** 被动判断本窗口是否使用 Codex；无输入；已打开编辑器（含非活动标签）或可见侧边栏返回 true；桥接异常传播，不主动激活 Codex。 */
  async inUse(): Promise<boolean> {
    const editor = vscode.window.tabGroups.all.some((group) =>
      group.tabs.some((tab) => {
        const input = tab.input;
        return (
          typeof input === "object" &&
          input !== null &&
          "viewType" in input &&
          input.viewType === "chatgpt.conversationEditor"
        );
      }),
    );
    return editor || (await codexInUse());
  }
  /** 判断是否有助手明确准备的重载恢复；无输入；待恢复且有原页面时返回 true；存储错误传播。 */
  async hasPendingRestore(): Promise<boolean> {
    const saved = await this.store.views(this.key);
    return saved.pending && saved.items.length > 0;
  }
  /** 保存本窗口页面，返回会话 ID。force 仅用于显式强制重载；observed 是刚从当前窗口核实的页面位置；读取或落盘失败传播。 */
  async capture(prepare = false, force = false, observed?: SavedView[]): Promise<string[]> {
    if (force && !prepare) {throw new Error("强制捕获仅允许用于手动重载准备。");}
    const previous = await this.store.views(this.key);
    if (previous.pending && !prepare) {
      return previous.items.map(item => item.id);
    }
    let items: SavedView[];
    if (force) {
      // 只允许页面探测失败；旧记录读取及合并后的落盘错误仍向外传播。
      items = await currentViews(true).catch(() => []);
      const merged = new Map<string, SavedView>();
      for (const item of [...previous.items, ...items]) {merged.set(`${item.surface}:${item.column}:${item.id}`, item);}
      items = [...merged.values()];
    } else {
      items = observed ?? await currentViews();
    }
    if (
      previous.pending &&
      prepare &&
      !force &&
      previous.items.some(
        (old) =>
          !items.some(
            (current) =>
              current.id === old.id && current.surface === old.surface,
          ),
      )
    ) {
      throw new Error("还有原对话未恢复，已保留完整记录，本次不再切号。");
    }
    if (!items.length && prepare) {items = previous.items;}
    await this.store.saveViews(this.key, {pending: prepare, items});
    if (prepare && this.preparedFromPending === undefined) {
      this.preparedFromPending = previous.pending;
    }
    if (prepare) {this.resetPerformed = false;}
    return items.map(item => item.id);
  }
  /** 撤销本实例取消的重载准备；无输入；只还原本轮新增的pending标记，保留页面和执行恢复记录；存储错误传播。 */
  async cancelReload(): Promise<void> {
    if (this.preparedFromPending === undefined) {
      return;
    }
    const saved = await this.store.views(this.key);
    await this.store.saveViews(this.key, {
      ...saved,
      pending: this.preparedFromPending,
    });
    this.preparedFromPending = undefined;
  }
  /** 打开保存的原对话；手动且没有记录时允许选择原任务；返回已打开数；无任务返回 0，状态/打开/存储失败传播。 */
  async restore(manual = false): Promise<number> {
    let saved = await this.store.views(this.key);
    const resetPending = saved.pending;
    if (!manual && !saved.items.length) {
      return 0;
    }
    if (manual && !saved.items.length) {
      let items = await currentViews();
      if (!items.length) {
        const choices = (await recentSessions()).map((item) => ({
          id: item.id,
          label: item.title,
        }));
        const picked = choices.length
          ? await vscode.window.showQuickPick(choices, {
              canPickMany: true,
              placeHolder:
                "选择要在本窗口打开的原任务（不会重启已完成或主动停止的任务）",
            })
          : undefined;
        items = (picked ?? []).map((item, index) => ({
          surface: "editor" as const,
          id: item.id,
          column: index + 1,
          active: index === 0,
        }));
      }
      saved = { pending: true, items };
      await this.store.saveViews(this.key, saved);
    }
    if (resetPending && !this.resetPerformed && saved.items.some((item) => item.surface === "editor")) {
      await resetEditors();
      this.resetPerformed = true;
    }
    let opened = 0;
    const failures: string[] = [];
    for (const item of [...saved.items].sort(
      (a, b) => Number(a.active) - Number(b.active),
    )) {
      try {
        if (item.surface === "sidebar") {
          await sidebarSession(item.id);
        } else {
          await openSession(item.id, {
            column: item.column,
          });
        }
        opened++;
      } catch (error) {
        failures.push(
          `${item.surface === "sidebar" ? "侧边栏" : `编辑区 ${item.column}`}：${error instanceof Error ? error.message : "未知打开错误"}`,
        );
      }
    }
    await this.store.saveViews(this.key, {
      ...saved,
      pending: failures.length > 0,
    });
    if (failures.length) {
      throw new Error(
        `有 ${failures.length} 个原对话未打开，记录已保留。${failures.join("；")}`,
      );
    }
    return opened;
  }
}
