import * as vscode from "vscode";
import { watchOfficialUpdates } from "./officialUpdates";
import { Runtime } from "./runtime";
import { Panel } from "./panel";
import { quotaStatus } from "./status";
import { disposeNativeCodexSessionStatus } from "./services/codexNativeSessionStatus";
import { createAgents } from "./agents/bootstrap";

/** 当前实例只在当前扩展宿主内存在。 */
let runtime: Runtime | undefined;

/** 激活本机账号助手；输入 VS Code 上下文；返回供本地集成验收使用的同源 API；初始化错误中文显示并传播。 */
export async function activate(
  context: vscode.ExtensionContext,
): Promise<Runtime> {
  const agents = createAgents(context);
  runtime = new Runtime(context, agents.client);
  const panel = new Panel(runtime, context.extensionUri, agents.panel);
  const officialUpdates = watchOfficialUpdates(context.extensionUri.fsPath, message => runtime?.notice(message));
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
  bar.tooltip = "打开 Codex 账号助手";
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
  await updateBar();
  return runtime;
}

/** VS Code 退出时释放官方 IPC；无参数；无返回；不抛约定异常。 */
export function deactivate(): void {
  disposeNativeCodexSessionStatus();
  runtime?.dispose();
}
