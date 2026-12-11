import * as vscode from "vscode";
import { setTimeout as delay } from "node:timers/promises";
import { relative, resolve } from "node:path";
import { normalizeNativePath } from "./utils/nativePaths";
import { installOfficialBridge } from "./bridgePatch";
import { record } from "./models";
import { codexHome } from "./sessions";
import { waitForNativeCodexSessionReady } from "./services/codexNativeSessionStatus";
import { AuthRefreshError } from "./credentials";

/** 官方页面桥接返回的非敏感页面位置。 */
export interface BridgeView {
  /** 页面属于侧边栏或编辑区。 */ surface: "sidebar" | "editor";
  /** 当前页面路由；尚未加载时缺失。 */ path?: string;
  /** 编辑器分栏号；侧边栏为 0。 */ column: number;
  /** 该页面是否拥有输入焦点。 */ active: boolean;
  /** 当前会话的可见可编辑输入框已挂载；不读取输入内容。 */ composerReady?: boolean;
}
/** 通过当前官方 app-server 刷新登录；无输入；实际请求结束才返回 void（调用方仍须核对落盘凭据）；桥接缺失、断连或协议异常抛脱敏 AuthRefreshError，官方明确需重新登录时 terminal 为 true。 */
export async function refreshOfficialAuth(): Promise<void> {
  try {
    if (!(await vscode.commands.getCommands(true)).includes("codexAccountHelper.bridge")) {
      throw new AuthRefreshError("官方 Codex 登录刷新适配未就绪，请安装侧边栏适配后重载一次。", false);
    }
    // 不能用本地超时提前释放调用方的切号锁：官方请求仍可能在稍后写回旧账号。
    const value = record(await vscode.commands.executeCommand<unknown>("codexAccountHelper.bridge", { action: "refresh-auth" }));
    if (value?.["version"] !== 2 || typeof value["refreshed"] !== "boolean") {
      throw new AuthRefreshError("官方 Codex 登录刷新适配协议不匹配，请安装新版适配后重载。", false);
    }
    if (value["refreshed"] === true) {return;}
    throw new AuthRefreshError(value["reauthenticate"] === true
      ? "官方 Codex 没有可用登录凭据，请重新登录后导入最新 auth.json。"
      : "官方 Codex 尚未确认登录刷新，请稍后检查。", value["reauthenticate"] === true);
  } catch (error) {
    if (error instanceof AuthRefreshError) {throw error;}
    throw new AuthRefreshError("无法完成官方 Codex 登录刷新，请检查现有网络和登录状态。", false);
  }
}
/** 被动读取本窗口是否有可见侧边栏或已打开编辑器；无输入；未加载桥接返回 false；协议/命令异常传播，不打开或探测页面。 */
export async function codexInUse(): Promise<boolean> {
  if (
    !(await vscode.commands.getCommands(true)).includes(
      "codexAccountHelper.bridge",
    )
  ) {
    return false;
  }
  const value = record(
    await vscode.commands.executeCommand<unknown>("codexAccountHelper.bridge", {
      action: "usage",
    }),
  );
  if (value?.["version"] !== 2 || typeof value["inUse"] !== "boolean") {
    throw new Error("Codex 使用状态适配未就绪，请安装新版侧边栏适配后重载。");
  }
  return value["inUse"];
}
/** 读取本窗口实际页面路由；repairIfMissing 仅用于手动切号时检查并安装缺失的适配；返回经过验证的元数据；桥接缺失或协议不符抛中文错误。 */
export async function bridgeViews(repairIfMissing = false): Promise<BridgeView[]> {
  if (
    !(await vscode.commands.getCommands(true)).includes(
      "codexAccountHelper.bridge",
    )
  ) {
    if (!repairIfMissing) {throw new Error("当前窗口尚未连接 Codex 侧边栏。");}
    const official = vscode.extensions.getExtension("openai.chatgpt");
    const helper = vscode.extensions.getExtension("local-tools.codex-account-helper");
    if (!official || !helper) {throw new Error("请在当前窗口启用 Codex 和 AI账号助手。");}
    await installOfficialBridge(official.extensionPath, helper.extensionPath);
    if (!official.isActive) {await official.activate();}
    if (!(await vscode.commands.getCommands(true)).includes("codexAccountHelper.bridge")) {
      throw new Error("侧边栏适配文件已就绪。请重载当前窗口，让 Codex 加载适配。");
    }
  }
  const value = record(
    await vscode.commands.executeCommand<unknown>("codexAccountHelper.bridge", {
      action: "snapshot",
    }),
  );
  if (value?.["version"] !== 2 || !Array.isArray(value["views"])) {
    throw new Error("官方 Codex 页面适配协议不匹配，已停止自动切号。");
  }
  const views: BridgeView[] = [];
  for (const item of value["views"] as unknown[]) {
    const row = record(item);
    const surface = row?.["surface"];
    const column = row?.["column"];
    const path = row?.["path"];
    if (
      (surface !== "sidebar" && surface !== "editor") ||
      typeof column !== "number" ||
      !Number.isInteger(column) ||
      column < 0 ||
      column > 9 ||
      (path !== undefined && (typeof path !== "string" || path.length > 160))
    ) {
      throw new Error("官方 Codex 页面位置无效，已停止自动切号。");
    }
    views.push({
      surface,
      column,
      path: typeof path === "string" ? path : undefined,
      active: row?.["active"] === true,
      composerReady: row?.["composerReady"] === true,
    });
  }
  return views;
}
/** 从本窗口读取准确会话的运行状态，指定日志时一并核对身份。旧接口或未加载时返回 undefined。 */
export async function windowSessionRunning(id: string, rolloutPath?: string): Promise<boolean | undefined> {
  try {
    const result = record(await vscode.commands.executeCommand<unknown>("codexAccountHelper.bridge", { action: "context-thread-status", id }));
    if (result?.["id"] !== id || typeof result["running"] !== "boolean" || typeof result["path"] !== "string") {return undefined;}
    if (rolloutPath && relative(resolve(normalizeNativePath(rolloutPath)), resolve(normalizeNativePath(result["path"]))) !== "") {return undefined;}
    return result["running"];
  } catch {return undefined;}
}

/** 等待本窗口或已验证的旧原生通道就绪；输入会话和毫秒上限；确认运行/空闲返回 true，超时 false；原生读取错误传播。 */
export async function waitForWindowSessionReady(id: string, timeoutMs = 40000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await windowSessionRunning(id) !== undefined) {return true;}
    if (await waitForNativeCodexSessionReady(codexHome(), id, undefined, Math.min(400, Math.max(1, deadline - Date.now())))) {return true;}
    if (Date.now() < deadline) {await delay(Math.min(200, deadline - Date.now()));}
  }
  return false;
}

/** 本窗口官方进程确认的最近轮次；不含消息正文或凭据。 */
export interface WindowRecoveryState {
  /** 未在本窗口加载，仅从官方历史核对到已结束的指定轮次。 */ historyOnly?: true;
  /** 是否仍在执行，false 表示官方已确认空闲。 */ running: boolean;
  /** 最近轮次的准确标识，不依赖有界日志尾部。 */ turnId: string;
  /** 官方轮次状态，用于区分完成、停止和失败。 */ turnStatus: "inProgress" | "interrupted" | "completed" | "failed";
}
/** 读取与数据库日志一致的本窗口轮次；输入会话及日志路径；返回确认状态，旧桥接或未加载时 undefined；只读错误按未知处理。 */
export async function windowRecoveryState(id: string, rolloutPath: string, terminalTurnId?: string): Promise<WindowRecoveryState | undefined> {
  try {
    const result = record(await vscode.commands.executeCommand<unknown>("codexAccountHelper.bridge", {
      action: "recovery-thread-status", id, ...(terminalTurnId ? {terminalTurnId} : {}),
    }));
    if (result?.["id"] !== id || typeof result["running"] !== "boolean" || typeof result["path"] !== "string" ||
      relative(resolve(normalizeNativePath(rolloutPath)), resolve(normalizeNativePath(result["path"]))) !== "" ||
      typeof result["turnId"] !== "string" || !result["turnId"] || result["turnId"].length > 256) {return undefined;}
    const turnStatus = result["turnStatus"];
    if (turnStatus !== "inProgress" && turnStatus !== "interrupted" && turnStatus !== "completed" && turnStatus !== "failed") {return undefined;}
    if (result["historyOnly"] === true) {
      if (result["running"] || result["turnId"] !== terminalTurnId || turnStatus === "inProgress") {return undefined;}
      return {running: false, turnId: result["turnId"], turnStatus, historyOnly: true};
    }
    return {running: result["running"], turnId: result["turnId"], turnStatus};
  } catch {return undefined;}
}

/** 在原侧边栏定位原会话；输入官方会话 ID；返回 void；路由未确认或 owner 未就绪抛中文错误。 */
export async function sidebarSession(id: string): Promise<void> {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) {
    throw new Error("侧边栏会话标识无效。");
  }
  await vscode.commands.executeCommand("codexAccountHelper.bridge", {
    action: "sidebar",
    id,
  });
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    if (
      (await bridgeViews()).some(
        (view) =>
          view.surface === "sidebar" &&
          view.path === `/local/${id}` &&
          view.composerReady === true,
      )
    ) {
      if (
        await waitForWindowSessionReady(id)
      ) {
        return;
      }
      break;
    }
    await delay(250);
  }
  throw new Error("原侧边栏会话尚未就绪，恢复记录已保留。");
}
