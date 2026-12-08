import * as vscode from "vscode";
import { randomBytes } from "node:crypto";
import { record } from "./models";
import { planLabel, isPro } from "./accounts";
import { Runtime, settings } from "./runtime";
import { teamMarkup, type AgentPanel } from "./agents/panel";

/** 单一中文管理面板；无浏览器服务，凭据不进入 webview。 */
export class Panel implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private readonly changed: vscode.Disposable;
  /** 输入运行对象和安装目录；创建面板控制器；无返回；不抛约定异常。 */
  constructor(
    private readonly runtime: Runtime,
    private readonly extensionUri: vscode.Uri,
    private readonly agents?: AgentPanel,
  ) {
    this.changed = runtime.onChange(() => {
      void this.publish().catch(() => undefined);
    });
  }
  /** 打开/聚焦管理界面；无输入；无返回；VS Code 面板错误传播。 */
  show(pane: "accounts" | "team" = "accounts"): void {
    if (this.panel) {
      this.panel.reveal();
      void this.panel.webview.postMessage({ type: "team_open", pane });
      void this.publish();
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      "codexAccountHelper.panel",
      "AI账号助手",
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, "media")],
      },
    );
    this.panel = panel;
    const nonce = randomBytes(18).toString("hex");
    const css = panel.webview
      .asWebviewUri(
        vscode.Uri.joinPath(this.extensionUri, "media", "panel.css"),
      )
      .toString();
    const js = panel.webview
      .asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "media", "panel.js"))
      .toString();
    const teamJs = panel.webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "media", "team.js")).toString();
    panel.webview.html = `<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${panel.webview.cspSource}; script-src 'nonce-${nonce}';"><link rel="stylesheet" href="${css}"><title>AI账号助手</title></head><body data-pane="${pane}"><main>
<header><div class="brand"><span class="brand-mark" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M19 8a8 8 0 0 0-13-2L3 9m0-5v5h5M5 16a8 8 0 0 0 13 2l3-3m0 5v-5h-5"/></svg></span><div><h1>账号轮换</h1><p>AI账号助手</p></div></div><span class="local-badge"><i></i> 本机运行</span></header>
<nav class="panel-tabs" aria-label="管理页"><button id="tab-accounts" aria-selected="true">账号轮换</button><button id="tab-team" aria-selected="false">轻量协作</button></nav><div id="accounts-pane"><section class="overview" aria-label="当前账号"><div class="overview-title"><div><span class="eyebrow">正在使用</span><h2 id="current-email">尚未导入当前账号</h2><span class="plan-badge" id="current-plan">套餐待识别</span><p id="current-subscription" class="subscription"></p></div><span class="badge" id="current-order">—</span></div><div class="overview-quotas" id="current-quota"></div><div class="overview-foot"><span id="updated">等待额度查询</span><span>切号后恢复原对话</span></div></section>
<div class="toolbar"><button id="import"><span aria-hidden="true">＋</span> 导入账号</button><button id="export" class="secondary" title="每个账号一个官方 auth.json 格式文件">导出全部账号</button><button id="refresh" class="secondary"><span aria-hidden="true">↻</span> 刷新额度</button><button id="refresh-login" class="secondary">刷新登录</button><button id="recover" class="secondary">恢复对话与任务</button></div>
<div id="notice" role="status">正在加载…</div>
<section aria-label="Antigravity 账号"><div class="heading"><h2>Antigravity</h2></div><div class="toolbar"><button id="antigravity-capture" class="secondary">保存当前账号</button><button id="antigravity-add" class="secondary">添加另一个账号</button><button id="antigravity-refresh" class="secondary">刷新当前额度</button><button id="antigravity-membership" class="secondary">打开 Google One</button></div><div id="antigravity-accounts" class="account-grid"></div></section>
<section><div class="heading"><div><h2>轮换队列 <span id="count"></span></h2><p class="hint">按编号依次循环，跳过停用和额度不足的账号。</p></div><span class="queue-loop" id="queue-path"></span></div><div id="accounts" class="account-grid"></div></section>
<details class="automation" open><summary>自动化设置 <span>即时保存</span></summary><div class="settings"><label class="switch-row"><span>额度不足时自动切号<small>按上方队列选择下一个可用账号</small></span><input id="autoSwitchEnabled" type="checkbox"></label><label class="switch-row"><span>自动重载与继续<small>恢复原会话，仅继续未完成的任务</small></span><input id="autoResumeEnabled" type="checkbox"></label><label class="setting-row"><span>五小时剩余额度阈值</span><span><input id="hourlyThreshold" type="number" min="0" max="20"> %</span></label><label class="setting-row"><span>每周剩余额度阈值</span><span><input id="weeklyThreshold" type="number" min="0" max="20"> %</span></label><label class="setting-row"><span>当前账号额度检查</span><span>每 <input id="currentRefreshSeconds" type="number" min="15" max="300"> 秒</span></label><label class="setting-row"><span>全部账号额度刷新</span><span>每 <input id="refreshMinutes" type="number" min="1" max="60"> 分钟</span></label></div><p class="hint settings-hint">达到剩余额度阈值时切号。未知额度不参与轮换；同一登录目录只由一个工具负责自动切号。</p></details>
</div>${teamMarkup()}<footer><span class="footer-dot"></span> 凭据保存在 VS Code 安全存储 · 仅在本机管理</footer></main><script nonce="${nonce}" src="${js}"></script><script nonce="${nonce}" src="${teamJs}"></script></body></html>`;
    panel.onDidDispose(() => {
      this.panel = undefined;
    });
    panel.webview.onDidReceiveMessage((value: unknown) => {
      void this.handle(value).catch((error) => {
        this.runtime.notice(
          error instanceof Error ? error.message : "操作失败。",
        );
        const type = record(value)?.["type"];
        if (typeof type === "string" && type.startsWith("team_")) {
          void this.panel?.webview.postMessage({ type: "team_error", message: this.runtime.message });
          if (type === "team_ready" || type === "team_refresh") {return;}
        }
        void vscode.window.showErrorMessage(this.runtime.message);
      });
    });
    void this.publish();
  }
  /** 发送只含展示元数据的状态；无输入；返回 void；数据读取错误传播。 */
  private async publish(): Promise<void> {
    if (!this.panel) {
      return;
    }
    const state = await this.runtime.store.state();
    const antigravity = await this.runtime.antigravity?.view();
    await this.panel.webview.postMessage({
      type: "state",
      antigravity,
      accounts: state.accounts.map((account) => ({
        ...account,
        planLabel: planLabel(account.planType),
        isPro: isPro(account.planType),
      })),
      activeId: await this.runtime.activeId(),
      settings: settings(),
      pending: await this.runtime.recovery.count(),
      message: this.runtime.message,
    });
  }
  /** 处理受限 UI 操作；输入未知消息；无返回；非法参数/操作失败抛中文 Error。 */
  private async handle(value: unknown): Promise<void> {
    const message = record(value);
    const type = message?.["type"];
    if (typeof type === "string" && type.startsWith("team_")) {
      if (!this.agents) {throw new Error("当前窗口未初始化本机协作组件。");}
      await this.panel?.webview.postMessage(await this.agents.handle(value));
      return;
    }
    if (type === "ready") {
      return this.publish();
    }
    if (type === "import") {
      const files = await vscode.window.showOpenDialog({
        canSelectMany: true,
        canSelectFolders: false,
        filters: { "Codex 认证文件": ["json"] },
        openLabel: "导入选中的账号",
      });
      if (files) {
        await this.runtime.importFiles(files.map((file) => file.fsPath));
      } else {
        this.runtime.notice("已取消导入。");
      }
    } else if (type === "export") {
      await this.runtime.exportAccounts();
    } else if (type === "antigravity_capture") {
      await this.runtime.antigravity.refresh();
    } else if (type === "antigravity_add") {
      await this.runtime.antigravity.add();
    } else if (type === "antigravity_refresh") {
      await this.runtime.antigravity.refresh(true);
    } else if (type === "antigravity_membership") {
      await vscode.env.openExternal(vscode.Uri.parse("https://one.google.com/settings"));
    } else if (type === "antigravity_switch" || type === "antigravity_subscription") {
      const id = message?.["id"];
      if (typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id)) {throw new Error("Antigravity 账号标识无效。");}
      if (type === "antigravity_switch") {await this.runtime.antigravity.switchAccount(id);}
      else {await this.runtime.antigravity.editSubscriptionDate(id);}
    } else if (type === "refresh") {
      await this.runtime.refreshAll();
    } else if (type === "refresh_login") {
      await this.runtime.refreshLogin();
    } else if (type === "refresh_resets") {
      const id = message?.["id"];
      if (id !== undefined && (typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id))) {throw new Error("重置卡账号标识无效。");}
      await this.runtime.refreshResets(id);
    } else if (type === "auto_reset") {
      const id = message?.["id"], enabled = message?.["enabled"];
      if (typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id) || typeof enabled !== "boolean") {throw new Error("临期自动使用的账号或开关无效。");}
      await this.runtime.setAutoReset(id, enabled);
    } else if (type === "use_reset" && typeof message?.["id"] === "string" && message["id"].length === 64 && typeof message["creditId"] === "string" && message["creditId"].length > 0 && message["creditId"].length <= 1024) {
      await this.runtime.useReset(message["id"], message["creditId"]);
    } else if (type === "recover") {
      await this.runtime.restoreTasks(true);
    } else if (type === "switch" && typeof message?.["id"] === "string") {
      if (message["force"] !== undefined && typeof message["force"] !== "boolean") {throw new Error("强制切换标记无效。");}
      if (message["force"] === true) {await this.runtime.switchAccount(message["id"], undefined, true);} else {await this.runtime.switchAccount(message["id"]);}
    } else if (
      type === "enable" &&
      typeof message?.["id"] === "string" &&
      typeof message["enabled"] === "boolean"
    ) {
      const id = message["id"];
      const enabled = message["enabled"];
      await this.runtime.store.update((state) => ({
        ...state,
        accounts: state.accounts.map((item) =>
          item.id === id ? { ...item, enabled } : item,
        ),
      }));
      this.runtime.notice(
        enabled ? "账号已启用。" : "账号已停用，不再参与自动轮换。",
      );
    } else if (
      type === "move" &&
      typeof message?.["id"] === "string" &&
      typeof message["position"] === "number"
    ) {
      await this.runtime.store.moveAccount(message["id"], message["position"]);
      this.runtime.notice("轮换顺序已保存，之后按新顺序循环。");
    } else if (type === "setting") {
      const key = message?.["key"];
      const setting = message?.["value"];
      if (typeof key !== "string") {
        throw new Error("设置名称无效。");
      }
      const boolean = ["autoSwitchEnabled", "autoResumeEnabled"].includes(key);
      const maximum =
        key === "currentRefreshSeconds"
          ? 300
          : key === "refreshMinutes"
            ? 60
            : 20;
      const minimum =
        key === "currentRefreshSeconds" ? 15 : key === "refreshMinutes" ? 1 : 0;
      if (
        boolean
          ? typeof setting !== "boolean"
          : ![
              "hourlyThreshold",
              "weeklyThreshold",
              "refreshMinutes",
              "currentRefreshSeconds",
            ].includes(key) ||
            typeof setting !== "number" ||
            !Number.isInteger(setting) ||
            setting < minimum ||
            setting > maximum
      ) {
        throw new Error("设置值超出允许范围。");
      }
      await vscode.workspace
        .getConfiguration("codexAccountHelper")
        .update(key, setting, vscode.ConfigurationTarget.Global);
      this.runtime.notice("设置已保存。");
    } else {
      throw new Error("不支持的操作。");
    }
    await this.publish();
  }
  /** 释放面板和订阅；无输入；无返回；不抛约定异常。 */
  dispose(): void {
    this.panel?.dispose();
    this.changed.dispose();
  }
}
