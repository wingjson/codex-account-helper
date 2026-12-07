import { existsSync, watch, type FSWatcher } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { record } from "./models";
import * as vscode from "vscode";
import { installOfficialBridge } from "./bridgePatch";
import { installOfficialHistory } from "./historyPatch";

/** 生命周期检查器；ready 表示首次检查结束，check 供手动修复复用同一队列，dispose 停止接收更新。 */
export interface OfficialUpdateWatcher {
  /** 首次自动检查的完成状态；失败已显示为通知，不拒绝扩展激活。 */
  ready: Promise<void>;
  /** 无参数；串行执行手动检查并返回完成状态；结构及文件错误传播。 */
  check(): Promise<void>;
  /** 无参数及返回值；停止监听；不约定抛出异常。 */
  dispose(): void;
}

/** 启动官方页面自动检查；输入助手目录与状态通知回调；返回检查器；自动失败通知，手动 check 的文件/结构错误传播。 */
export function watchOfficialUpdates(helperRoot: string, notice: (message: string) => void,
  nativeHistory?: (available: boolean) => PromiseLike<unknown>): OfficialUpdateWatcher {
  let disposed = false;
  let pending = Promise.resolve();
  /** 串行检查此刻启用的官方扩展；无参数；完成返回 void；结构及文件错误由调用方处理。 */
  const check = (): Promise<void> => {
    const task = pending.then(async () => {
      if (disposed) {return;}
      const official = vscode.extensions.getExtension("openai.chatgpt");
      if (!official) {return;}
      const history = await installOfficialHistory(official.extensionPath).then(changed => ({ changed }), (error: unknown) => ({ error }));
      if (disposed || vscode.extensions.getExtension("openai.chatgpt")?.extensionPath !== official.extensionPath) {return;}
      await nativeHistory?.(!("error" in history));
      if (disposed || vscode.extensions.getExtension("openai.chatgpt")?.extensionPath !== official.extensionPath) {return;}
      // 更新后的旧窗口沿用当前已安装助手的适配文件，不能把它覆盖回旧版本。
      const activeHelperRoot = vscode.extensions.getExtension("local-tools.codex-account-helper")?.extensionPath ?? helperRoot;
      const fullChanged = await installOfficialBridge(official.extensionPath, activeHelperRoot);
      if ("error" in history) {
        const reason = history.error instanceof Error ? history.error.message : "文件检查失败";
        const state = fullChanged ? "切号及页面恢复适配已安装，重载当前窗口后生效；" : "";
        throw new Error(state + "历史入口适配失败：" + reason);
      }
      if (!disposed && (history.changed || fullChanged)) {
        notice(fullChanged
          ? "已自动适配当前 Codex 版本；重载当前窗口后启用切号及页面恢复。"
          : "Codex 历史入口已自动补回，新打开的 Codex 页面生效。");
      }
    });
    pending = task.catch(() => {});
    return task;
  };
  /** 将自动检查失败显示为状态；输入失败原因；无返回；通知回调异常传播。 */
  const report = (error: unknown): void => {
    if (!disposed) {notice(`Codex 自动适配未完成：${error instanceof Error ? error.message : "文件检查失败"}`);}
  };
  // VS Code may install the next version while getExtension still points to the loaded one.
  const directory = dirname(helperRoot);
  const index = join(directory, "extensions.json");
  let watcher: FSWatcher | undefined;
  const prepareInstalled = async (): Promise<void> => {
    const rows: unknown = JSON.parse(await readFile(index, "utf8"));
    if (!Array.isArray(rows) || disposed) {return;}
    const installed = (id: string): string | undefined => {
      const row: unknown = rows.find(item => record(record(item)?.["identifier"])?.["id"] === id);
      const name = record(row)?.["relativeLocation"];
      if (typeof name === "string" && name.startsWith(id + "-") && /^[a-z0-9.-]+$/i.test(name)) {return join(directory, name);}
      return undefined;
    };
    const next = installed("openai.chatgpt");
    const helper = installed("local-tools.codex-account-helper");
    const active = vscode.extensions.getExtension("openai.chatgpt");
    if (next && helper && active && resolve(next) !== resolve(active.extensionPath)) {
      // 旧版本有共用页面文件，先完成两项中的第一项，再准备侧边栏。
      const history = await installOfficialHistory(next).catch((error: unknown) => ({ error }));
      if (disposed) {return;}
      await installOfficialBridge(next, helper);
      if (typeof history === "object") {throw history.error;}
    }
  };
  const schedule = (): void => {pending = pending.then(prepareInstalled).catch(report);};
  if (existsSync(index)) {
    try {
      watcher = watch(directory, (_event, file) => {if (!disposed && (!file || file === "extensions.json")) {schedule();}});
      watcher.on("error", report);
      schedule();
    } catch (error) {report(error);}
  }
  const listener = vscode.extensions.onDidChange(() => { void check().catch(report); });
  return {
    ready: check().catch(report),
    check,
    /** 停止监听并抑制在途结果通知；无输入及返回；不取消已经开始的原子文件操作。 */
    dispose(): void { disposed = true; watcher?.close(); listener.dispose(); },
  };
}
