import * as vscode from "vscode";
import { installOfficialBridge, officialBridgeVersion } from "./bridgePatch";
import { installOfficialHistory } from "./historyPatch";
import { rspackVersion } from "./rspackBridge";
import { record } from "./models";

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
export function watchOfficialUpdates(helperRoot: string, notice: (message: string) => void): OfficialUpdateWatcher {
  let disposed = false;
  let pending = Promise.resolve();
  /** 串行检查此刻启用的官方扩展；无参数；完成返回 void；结构及文件错误由调用方处理。 */
  const check = (): Promise<void> => {
    const task = pending.then(async () => {
      if (disposed) {return;}
      const official = vscode.extensions.getExtension("openai.chatgpt");
      if (!official) {return;}
      const historyChanged = await installOfficialHistory(official.extensionPath);
      if (disposed || vscode.extensions.getExtension("openai.chatgpt")?.extensionPath !== official.extensionPath) {return;}
      const version = record(official.packageJSON as unknown)?.["version"];
      const fullChanged = version === officialBridgeVersion || version === rspackVersion
        ? await installOfficialBridge(official.extensionPath, helperRoot) : false;
      if (!disposed && (historyChanged || fullChanged)) {
        notice(fullChanged
          ? "Codex 历史入口已修复，新打开的页面生效；重载窗口后启用本次页面恢复适配。"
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
  const listener = vscode.extensions.onDidChange(() => { void check().catch(report); });
  return {
    ready: check().catch(report),
    check,
    /** 停止监听并抑制在途结果通知；无输入及返回；不取消已经开始的原子文件操作。 */
    dispose(): void { disposed = true; listener.dispose(); },
  };
}
