import * as vscode from "vscode";
import { watchOfficialUpdates } from "./officialUpdates";
import { openHistoryEditor, recentSessions } from "./sessions";
import { Runtime } from "./runtime";
import { Panel } from "./panel";
import { quotaStatus } from "./status";
import { disposeNativeCodexSessionStatus } from "./services/codexNativeSessionStatus";
import { createAgents } from "./agents/bootstrap";
import { inspectPreviousWindow } from "./windowCheckpoint";

/** 当前实例只在当前扩展宿主内存在。 */
let runtime: Runtime | undefined;

/** 激活本机账号助手；输入 VS Code 上下文；返回供本地集成验收使用的同源 API；初始化错误中文显示并传播。 */
export async function activate(
  context: vscode.ExtensionContext,
): Promise<Runtime> {
  const agents = createAgents(context);
  const log = vscode.window.createOutputChannel("AI账号助手", {log: true});
  context.subscriptions.push(log);
  runtime = new Runtime(context, agents.client, message => log.info(message));
  const panel = new Panel(runtime, context.extensionUri, agents.panel);
  const officialUpdates = watchOfficialUpdates(context.extensionUri.fsPath,
    message => { log.info(message); runtime?.notice(message); },
    available => vscode.commands.executeCommand("setContext", "codexAccountHelper.nativeHistory", available));
  context.subscriptions.push({ dispose: () => agents.client.dispose() });
  context.subscriptions.push(runtime, panel, officialUpdates);
  const command = (
    name: string,
    action: (...args: unknown[]) => Promise<unknown> | void,
  ): void => {
    context.subscriptions.push(
      vscode.commands.registerCommand(
        `codexAccountHelper.${name}`,
        async (...args: unknown[]) => {
          try {
            return await action(...args);
          } catch (error) {
            const message =
              error instanceof Error ? error.message : "操作失败。";
            runtime?.notice(message);
            void vscode.window.showErrorMessage(message);
            throw error;
          }
        },
      ),
    );
  };
  command("open", () => panel.show());
  command("history", async () => {
    const choices = (await recentSessions()).map(({ id, title }) => ({ id, label: title }));
    if (!choices.length) {
      await vscode.window.showInformationMessage("当前工作区没有最近的本地 Codex 对话。");
      return;
    }
    const choice = await vscode.window.showQuickPick(choices, { placeHolder: "选择要打开的最近对话" });
    if (choice) {await openHistoryEditor(choice.id, vscode.window.tabGroups.activeTabGroup.viewColumn);}
  });
  command("collaboration", () => panel.show("team"));
  command("installBridge", async () => {
    await officialUpdates.check();
    runtime?.notice("Codex 历史入口与页面适配已检查；新打开的页面生效，首次页面恢复适配需重载一次窗口。");
  });
  command("import", async () => {
    const picked = await vscode.window.showOpenDialog({
      canSelectMany: true,
      canSelectFolders: false,
      filters: { "Codex 认证文件": ["json"] },
      openLabel: "导入账号",
    });
    if (picked) {
      await runtime?.importFiles(picked.map((item) => item.fsPath));
    }
  });
  command("export", async () => runtime?.exportAccounts());
  command("refresh", async () => runtime?.refreshAll());
  command("refreshLogin", async () => runtime?.refreshLogin());
  command("switch", async () => {
    const state = await runtime!.store.state();
    const picked = await vscode.window.showQuickPick(
      state.accounts
        .filter((item) => item.enabled)
        .map((item) => ({ label: item.email, id: item.id })),
      { placeHolder: "选择要切换到的账号" },
    );
    if (picked) {
      await runtime?.switchAccount(picked.id);
    }
  });
  command("recover", async () => runtime?.restoreTasks(true));
  const bar = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    100,
  );
  bar.name = "Codex 当前账号额度";
  bar.text = "$(pulse) 额度加载中…";
  bar.command = "codexAccountHelper.open";
  bar.tooltip = "打开 AI账号助手";
  let revision = 0;
  const updateBar = async (): Promise<void> => {
    const current = ++revision;
    try {
      const [state, activeId] = await Promise.all([
        runtime!.store.state(),
        runtime!.activeId(),
      ]);
      if (current !== revision) {
        return;
      }
      const display = quotaStatus(
        state.accounts.find((account) => account.id === activeId),
      );
      bar.text = display.text;
      bar.tooltip = `${display.tooltip}\n\n${runtime!.message}`;
    } catch {
      if (current !== revision) {
        return;
      }
      bar.text = "$(warning) 额度读取失败";
      bar.tooltip = "无法读取当前账号。点击打开管理界面检查状态。";
    }
  };
  context.subscriptions.push(
    runtime.onChange(() => {
      void updateBar();
    }),
  );
  bar.show();
  context.subscriptions.push(bar);
  await officialUpdates.ready;
  await runtime.start();
  void inspectPreviousWindow(context, runtime.store, log).catch(() => {
    log.warn("上次启动的窗口断点未能核对。");
  });
  await updateBar();
  return runtime;
}

/** VS Code 退出时释放官方 IPC；无参数；无返回；不抛约定异常。 */
export function deactivate(): void {
  disposeNativeCodexSessionStatus();
  runtime?.dispose();
}
