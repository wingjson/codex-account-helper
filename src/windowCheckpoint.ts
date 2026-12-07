import * as vscode from "vscode";
import { codexHome, openSessionIds, openSession, readSessionState } from "./sessions";
import { readdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { workspaceKey, type Store } from "./store";
import type { SavedView } from "./models";

/** 在上次启动的同一工作区查找仍打开的原编辑页。只读断点，窗口归属不唯一时返回空。文件错误传播。 */
export async function previousWindowCheckpoint(
  store: Pick<Store, "views" | "recovery">,
  home: string,
  logDirectory: string,
  editorIds: readonly string[],
): Promise<{ key: string; items: { view: SavedView; turnId: string }[] } | undefined> {
  if (!editorIds.length) {return undefined;}
  const windowDirectory = dirname(dirname(logDirectory));
  const session = dirname(windowDirectory);
  const stamp = /^\d{8}T\d{6}$/;
  if (!stamp.test(basename(session))) {return undefined;}
  const logs = dirname(session);
  const previous = (await readdir(logs, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && stamp.test(entry.name) && entry.name < basename(session))
    .map(entry => entry.name).sort().at(-1);
  if (!previous) {return undefined;}
  const windows = await readdir(join(logs, previous), { withFileTypes: true });
  const currentIds = new Set(editorIds);
  const matches = [];
  for (const entry of windows.filter(entry => entry.isDirectory() && /^window\d+$/.test(entry.name))) {
    const key = workspaceKey(home, join(logs, previous, entry.name, "exthost", basename(logDirectory)));
    const snapshot = await store.views(key);
    const editors = snapshot.items.filter(view => view.surface === "editor");
    const ids = new Set(editors.map(view => view.id));
    if (ids.size === currentIds.size && editorIds.every(id => ids.has(id))) {
      matches.push({ key, editors, pending: snapshot.pending });
    }
  }
  if (matches.length !== 1 || !matches[0]?.pending) {return undefined;}
  const {key, editors} = matches[0];
  const records = await store.recovery(key);
  const items = records.flatMap(record => {
    const view = editors.find(editor => editor.id === record.id);
    return view && record.workspace === key && record.phase === "pending" && record.turnId
      ? [{view, turnId: record.turnId}] : [];
  });
  return items.length ? {key, items} : undefined;
}

/** 核对上次启动留下的本地断点，仅在同一轮仍中断时提示打开原页。输入当前窗口、存储与日志；返回 void；读取及打开错误传播。 */
export async function inspectPreviousWindow(
  context: vscode.ExtensionContext, store: Store, log: vscode.LogOutputChannel,
): Promise<void> {
  if (!vscode.workspace.getConfiguration("codexAccountHelper").get<boolean>("autoResumeEnabled", true)) {return;}
  const checkpoint = await previousWindowCheckpoint(store, codexHome(), context.logUri.fsPath, openSessionIds());
  if (!checkpoint) {return;}
  log.info(`找到上次启动的本地断点 recovery-${checkpoint.key}.json，共 ${checkpoint.items.length} 条匹配的编辑区记录。`);
  const verified = await Promise.allSettled(checkpoint.items.map(async item => {
    const state = await readSessionState(item.view.id);
    return state.turnId === item.turnId && state.outcome === "interrupted" && state.running === false ? item.view : undefined;
  }));
  if (verified.some(item => item.status === "rejected")) {log.warn("部分原轮次的状态未能核对。");}
  const interrupted = verified.flatMap(item => item.status === "fulfilled" && item.value ? [item.value] : []);
  if (!interrupted.length) {return;}
  const seenKey = "lastNotifiedCheckpoint." + basename(dirname(dirname(context.logUri.fsPath)));
  if (context.workspaceState.get<string>(seenKey) === checkpoint.key) {return;}
  await context.workspaceState.update(seenKey, checkpoint.key);
  const action = "查看原对话";
  if (await vscode.window.showWarningMessage(`上次关闭 VS Code 时，有 ${interrupted.length} 个编辑区任务中断，原进度已保存。`, action) !== action) {return;}
  const view = interrupted.length === 1 ? interrupted[0] : (await vscode.window.showQuickPick(interrupted.map(item => ({
    label: `编辑区 ${item.column}`, description: item.id, view: item,
  })), {placeHolder: "选择要查看的原对话"}))?.view;
  if (view) {await openSession(view.id, {column: view.column});}
}
