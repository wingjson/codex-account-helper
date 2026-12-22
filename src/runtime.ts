import * as vscode from "vscode";
import { readFile, rm, mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { parseAuth, exhausted, chooseNext, claims } from "./accounts";
import { Store, workspaceKey } from "./store";
import { atomicJson, withLock } from "./coordination";
import { Provider } from "./provider";
import { currentViews, WindowViews } from "./views";
import { Recovery } from "./recovery";
import { codexHome } from "./sessions";
import type { Account, AuthFile } from "./models";
import { ResetManager } from "./resetManager";
import { CredentialManager } from "./credentials";
import { CockpitCredentials } from "./cockpitCredentials";
import { bridgeViews, refreshOfficialAuth } from "./bridge";
import type { AgentClient } from "./agents/client";
import { ContextHandoffRuntime } from "./contextHandoffRuntime";
import { AntigravityAccounts } from "./antigravityAccounts";
import { AntigravityNative } from "./antigravityNative";

export interface Settings {
  /** 是否按额度自动切号。 */ autoSwitch: boolean;
  /** 是否重载并恢复原任务。 */ autoResume: boolean;
  /** 五小时剩余额度阈值，百分比。 */ hourly: number;
  /** 周剩余额度阈值，百分比。 */ weekly: number;
  /** 全部账号刷新分钟数。 */ refreshMinutes: number;
  /** 当前账号额度检查间隔，秒。 */ currentRefreshSeconds: number;
}

/** 读取受约束的中文设置；无输入；返回自动化设置；不抛约定异常。 */
export function settings(): Settings {
  const config = vscode.workspace.getConfiguration("codexAccountHelper");
  return {
    autoSwitch: config.get<boolean>("autoSwitchEnabled", true),
    autoResume: config.get<boolean>("autoResumeEnabled", true),
    hourly: config.get<number>("hourlyThreshold", 5),
    weekly: config.get<number>("weeklyThreshold", 0),
    refreshMinutes: config.get<number>("refreshMinutes", 10),
    currentRefreshSeconds: config.get<number>("currentRefreshSeconds", 60),
  };
}

/** 本机额度轮换和重载编排，所有 UI 与命令共享同一个运行对象。 */
export class Runtime implements vscode.Disposable {
  readonly store: Store;
  /** VS Code 版 Antigravity 的独立个人账号管理。 */
  readonly antigravity: AntigravityAccounts;
  readonly recovery: Recovery;
  readonly views: WindowViews;
  private initializing = true;
  private readonly provider: Provider;
  private readonly credentials: CredentialManager;
  private readonly resetCards: ResetManager;
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onChange = this.changed.event;
  private timer: ReturnType<typeof setInterval> | undefined;
  private seenGeneration: string | undefined;
  private ticking = false;
  private refreshing = false;
  /** 同一窗口的导出操作串行处理，避免重复打开目录选择器。 */
  private exporting = false;
  /** 交接与卡片维护共用一个在途操作，不阻塞额度监控，也不重复启动。 */
  private maintenanceWork: Promise<void> | undefined;
  /** 自动额度批次结束后仍需在维护中更新卡片展示。 */
  private resetRefreshPending = false;
  private switching = false;
  private reloading = false;
  private disposed = false;
  private lastCurrent = 0;
  private lastAll = 0;
  private lastAuthCheck = 0;
  private lastCapture = 0;
  /** 已处理的明确额度错误时间，防止同轮普通事件或重复捕获造成查询风暴。 */
  private lastQuotaLimitAt = 0;
  /** 外部账号变化后的观察边界；首次允许最近两分钟内的明确错误。 */
  private accountObservedAt = Date.now() - 120000;
  private currentId = "";
  private lastAutoFailure = 0;
  private lastAutoResetCheck = 0;
  private readonly autoResetConfirmations = new Map<string, symbol>();
  private information = "准备就绪。";
  private recoveryFailure: string | undefined;
  private restoringWork: Promise<void> | undefined;
  /** 启动恢复尚有明确未提交的任务或页面未打开，沿用后台检查继续等待就绪。 */
  private recoveryPending = false;
  /** 已恢复过页面后，后台重试只处理队列，避免反复切换标签和焦点。 */
  private restoredViews = false;
  private readonly contextHandoff: ContextHandoffRuntime;
  private handoffCheck: Promise<void> | undefined;
  /** 展示最近恢复失败，直到用户重试；无输入；返回中文状态；不抛异常。 */
  get message(): string {
    return this.recoveryFailure ?? this.information;
  }

  /** 输入扩展上下文、可选协作客户端及本机步骤日志回调；建立本机服务；无返回；代理配置无效抛 Error。 */
  constructor(private readonly context: vscode.ExtensionContext, private readonly agentJobs?: Pick<AgentClient, "prepareCodexAuthSwitch" | "finishCodexAuthSwitch">,
    private readonly trace: (message: string) => void = () => {}) {
    this.store = new Store(context);
    this.antigravity = new AntigravityAccounts(context, this.store.directory, message => this.notice(message),
      new AntigravityNative(() => context.extensionUri.fsPath, async () => {
        if (this.switching || this.reloading) {throw new Error("本窗口正在处理账号或重载，请稍后重试。");}
        await this.performReload(true);
      }));
    const proxy = vscode.workspace
      .getConfiguration("http")
      .get<string>("proxy");
    const home = codexHome();
    const cockpit = new CockpitCredentials();
    this.credentials = new CredentialManager(this.store, home, refreshOfficialAuth, account => cockpit.load(account));
    this.provider = new Provider(proxy?.trim() ? proxy : undefined, (auth, perform) => this.credentials.refresh(auth, perform));
    this.resetCards = new ResetManager(this.store, this.provider, (id, auth) => this.acceptRefreshedAuth(id, auth), Date.now, id => this.credentials.load(id));
    const key = workspaceKey(codexHome(), context.logUri.fsPath);
    this.recovery = new Recovery(this.store, key, (text) => this.notice(text));
    this.views = new WindowViews(this.store, key);
    this.contextHandoff = new ContextHandoffRuntime(this.store.directory,
      () => !this.disposed && !this.initializing && !this.switching && !this.reloading && !this.restoringWork &&
        vscode.workspace.getConfiguration("codexAccountHelper").get<boolean>("autoContextHandoffEnabled", true),
      message => this.notice(message));
  }
  /** 初始化并开始监控；无输入；完成返回 void；存储错误传播。 */
  async start(): Promise<void> {
    const state = await this.store.state();
    this.seenGeneration = state.generation;
    this.currentId = await this.activeId();
    await this.context.workspaceState.update(
      "runtimeAccountId",
      this.currentId,
    );
    this.timer = setInterval(() => {
      void this.tick().catch((error) =>
        this.notice(
          error instanceof Error
            ? error.message
            : "后台检查失败，请打开面板查看账号状态。",
        ),
      );
    }, 3000);
    this.context.subscriptions.push(
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration("codexAccountHelper")) {
          this.changed.fire();
        }
      }),
    );
    let shouldRestore = false;
    if (settings().autoResume) {
      try {
        shouldRestore = await this.views.hasPendingRestore() || await this.recovery.retryable() || await this.views.inUse();
      } catch (error) {
        // 启动时页面可能还未就绪。下一次定时检查会先确认窗口，再尝试恢复。
        this.recoveryPending = true;
        this.notice(error instanceof Error ? error.message : "暂时无法读取本窗口状态，等待下次检查。");
      }
    }
    if (shouldRestore) {
      void this.restoreTasks()
        .finally(() => {
          this.initializing = false;
        })
        .catch((error) =>
          this.notice(
            error instanceof Error ? error.message : "恢复失败，记录已保留。",
          ),
        );
    } else {
      this.initializing = false;
    }
    void this.antigravity.refreshSavedCurrent()
      .catch(() => this.trace("Antigravity 启动时未能确认当前登录，请在面板刷新额度。"))
      .finally(() => this.changed.fire());
    this.changed.fire();
  }
  /** 确认开始事件属于当前窗口并保存轮次与位置；输入会话、轮次及 Unix 毫秒；无返回；桥接或文件错误传播。 */
  async observeStartedTurn(id: string, turnId: string, observedAt: number): Promise<void> {
    if (this.disposed || !settings().autoResume) {return;}
    const observed = await currentViews(true);
    if (!observed.some(view => view.id === id) || this.disposed) {return;}
    await Promise.all([
      this.recovery.captureStarted(id, turnId, observedAt),
      this.switching || this.reloading ? undefined : this.views.capture(false, false, observed),
    ]);
  }
  /** 展示状态；输入中文文本；无返回；不抛约定异常。 */
  notice(text: string): void {
    this.information = text;
    this.changed.fire();
  }
  /** 读取官方当前账号；无输入；返回 ID，未登录为空；权限/格式错误传播。 */
  async activeId(): Promise<string> {
    try {
      return parseAuth(
        JSON.parse(
          await readFile(join(codexHome(), "auth.json"), "utf8"),
        ) as unknown,
      ).account.id;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return "";
      }
      throw new Error("无法读取当前 Codex 登录状态。");
    }
  }
  /** 批量导入明确选择的文件；输入文件路径；返回成功数；单文件错误以中文反馈，继续其余文件。 */
  async importFiles(files: string[]): Promise<number> {
    let count = 0;
    let failed = 0;
    for (const file of files) {
      try {
        await this.credentials.importFile(file);
        count++;
      } catch {
        failed++;
      }
    }
    this.notice(
      `导入完成：成功 ${count} 个${failed ? `，失败 ${failed} 个（请检查 auth.json 格式）` : ""}。`,
    );
    if (count) {
      await this.refreshAll();
    }
    return count;
  }
  /** 用本机列表核对来源和账号 ID，经用户确认后只删除助手副本。取消或成功无返回，账号缺失及存储错误传播。 */
  async deleteAccount(provider: "codex" | "antigravity", id: string): Promise<void> {
    const account = provider === "codex"
      ? (await this.store.state()).accounts.find(item => item.id === id)
      : (await this.antigravity.view()).accounts.find(item => item.id === id);
    if (!account) {throw new Error("账号已不存在，请刷新列表。");}
    const name = provider === "codex" ? "Codex（GPT）" : "Antigravity（Gemini）";
    let detail = "添加或切换账号时会保存当前登录。若正在使用这个账号，建议先切换再删除。";
    if ("accountId" in account) {
      detail = `账号/工作区：${account.accountId}\n重新使用时需要再次导入。已导出的文件会保留。`;
      if (account.resetAttempts?.some(attempt => attempt.state !== "finished")) {
        detail += "\n有重置卡使用结果待核实，删除也会清除本机用卡记录。建议先核实，避免重复使用。";
      }
    }
    const answer = await vscode.window.showWarningMessage(`从助手删除 ${name} 账号 ${account.email}？`, {
      modal: true,
      detail: `仅删除助手在本机保存的账号记录和登录凭据，不会退出登录或注销官方账号。\n${detail}`,
    }, "删除账号");
    if (this.disposed) {return;}
    if (answer !== "删除账号") {this.notice("已取消删除。"); return;}
    if (provider === "codex") {
      await this.store.deleteAccount(id);
      this.autoResetConfirmations.delete(id);
    } else {
      await this.antigravity.deleteAccount(id);
    }
    this.notice(`已从助手删除 ${name} 账号 ${account.email}。`);
  }
  /**
   * 将全部已保存账号分别导出为官方 auth.json 内容，包含已停用的账号。
   * - args: 无参数，由本机目录选择器确定导出位置。
   * - return: 成功写出的账号数；取消、没有账号或重复点击时为 0。
   * - raise: 目录创建和选择器错误传播；单账号读取或写入失败以账号名汇总，其余账号继续导出。
   */
  async exportAccounts(): Promise<number> {
    if (this.exporting) {
      this.notice("正在导出账号，请等待本次导出完成。");
      return 0;
    }
    this.exporting = true;
    try {
      const { accounts } = await this.store.state();
      if (!accounts.length) {
        this.notice("还没有可导出的账号，请先导入账号。");
        return 0;
      }
      const selected = await vscode.window.showOpenDialog({
        title: "选择导出位置（每个账号一个 JSON 文件，含登录凭据）",
        canSelectFiles: false,
        canSelectFolders: true,
        canSelectMany: false,
        openLabel: "导出全部账号",
      });
      if (!selected?.[0]) {
        this.notice("已取消导出。");
        return 0;
      }
      const directory = await mkdtemp(join(selected[0].fsPath, "codex-auth-"));
      let count = 0;
      const failed: string[] = [];
      for (const [index, account] of accounts.entries()) {
        const name = account.email.replace(/[^a-zA-Z0-9@._-]/g, "_").slice(0, 80);
        const file = join(directory, `${String(index + 1).padStart(2, "0")}-${name}.auth.json`);
        try {
          await withLock(this.store.directory, `credential-${account.id}`, async () => {
            const auth = await this.credentials.load(account.id);
            if (!auth.tokens.refresh_token ||
              (auth.last_refresh !== undefined && !Number.isFinite(Date.parse(auth.last_refresh)))) {
              throw new Error("此账号缺少有效的刷新凭据或刷新时间。");
            }
            await atomicJson(file, auth);
          });
          count++;
        } catch {
          failed.push(account.email);
        }
      }
      this.notice(
        `导出完成：成功 ${count}/${accounts.length} 个账号${failed.length ? `，失败 ${failed.length} 个（${failed.join("、")}，请检查登录状态及目录权限）` : ""}。保存位置：${directory}`,
      );
      return count;
    } finally {
      this.exporting = false;
    }
  }
  /** 刷新单账号额度及到期的订阅快照；输入账号和是否强制查询订阅；返回 void；额度失败转为账号错误。 */
  private async refreshOne(account: Account, refreshSubscription = false): Promise<void> {
    try {
      await withLock(
        this.store.directory,
        `credential-${account.id}`,
        async () => {
          const auth = await this.credentials.load(account.id);
          let credentialPlan = parseAuth(auth).account.planType;
          const checkSubscription = refreshSubscription || !account.subscription ||
            Date.now() - account.subscription.checkedAt >= (account.subscription.unavailable ? 10 * 60 * 1000 : 6 * 60 * 60 * 1000);
          const usage = await this.provider.quota(auth, async (updated) => {
            credentialPlan = parseAuth(updated).account.planType;
            await this.acceptRefreshedAuth(account.id, updated);
          }, checkSubscription);
          await this.store.update((state) => ({
            ...state,
            accounts: state.accounts.map((item) =>
              item.id === account.id
                ? {
                    ...item,
                    quota: usage.quota,
                    subscription: usage.subscription?.unavailable
                      ? { ...item.subscription, ...usage.subscription }
                      : usage.subscription ?? item.subscription,
                    planType: usage.planType ?? credentialPlan ?? item.planType,
                    error: undefined,
                  }
                : item,
            ),
          }));
        },
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : "额度查询失败。";
      await this.store.update((state) => ({
        ...state,
        accounts: state.accounts.map((item) =>
          item.id === account.id ? { ...item, error: message } : item,
        ),
      }));
    }
    this.changed.fire();
  }
  /** 核对协调器已保存的续期结果；输入所选身份与新认证；无返回；身份不符抛 Error，不在回调中重新覆盖凭据。 */
  private acceptRefreshedAuth(id: string, auth: AuthFile): Promise<void> {
    if (parseAuth(auth).account.id !== id) {throw new Error("刷新后的凭据身份不匹配，未覆盖账号。");}
    return Promise.resolve();
  }
  /** 由用户主动续期当前登录并重新查询额度；无输入；返回 void；未导入、账号变化或续期失败抛 Error，不重载窗口。 */
  async refreshLogin(): Promise<void> {
    const id = await this.activeId();
    const account = (await this.store.state()).accounts.find(item => item.id === id);
    if (!account) {throw new Error("请先导入当前 Codex 账号，再刷新登录。");}
    await withLock(this.store.directory, `credential-${id}`, async () => {
      const auth = await this.credentials.load(id);
      await this.credentials.refresh(auth, () => Promise.reject(new Error("当前账号已变化，请刷新管理页后重试。")));
    });
    await this.refreshOne(account);
    this.notice("已核对当前账号登录凭据；无需重载，额度查询结果见账号状态。");
  }
  /** 每分钟核对当前账号认证，仅在已知访问令牌进入到期前十分钟时交原生进程续期；输入账号身份；返回 void；读取或续期错误传播，未知有效期不强制轮换。 */
  private async maintainLogin(id: string): Promise<void> {
    await withLock(this.store.directory, `credential-${id}`, async () => {
      const auth = await this.credentials.load(id);
      let expiry: unknown;
      try {expiry = claims(auth.tokens.access_token)["exp"];}
      catch {return;}
      if (typeof expiry === "number" && Number.isFinite(expiry) && expiry * 1000 <= Date.now() + 10 * 60000) {
        await this.credentials.refresh(auth, () => Promise.reject(new Error("当前登录已变化，下次检查时再同步。")));
      }
    });
  }
  /** 仅查询全部或指定账号重置卡；输入可选本地 ID；返回 void；未知账号和存储错误传播，不使用卡片。 */
  async refreshResets(id?: string): Promise<void> {
    const result = await this.resetCards.refresh(id);
    this.notice(`重置卡已查询：成功 ${result.succeeded} 个账号${result.failed ? `，${result.failed} 个查询失败，请查看各账号提示` : ""}。`);
  }
  /** 保存单账号临期自动使用授权；输入本地账号 ID 和开关；开启需原生明确确认，关闭立即生效，返回 void；未知账号、信息变化或存储失败抛 Error，不直接使用卡片。 */
  async setAutoReset(id: string, enabled: boolean): Promise<void> {
    if (!enabled) {this.autoResetConfirmations.delete(id);}
    const account = (await this.store.state()).accounts.find(value => value.id === id);
    if (!account) {throw new Error("账号已不存在，请刷新列表后重试。");}
    if (!enabled) {
      await this.store.update(state => {
        if (!state.accounts.some(value => value.id === id)) {throw new Error("账号已不存在，未更新自动使用授权。");}
        return { ...state, accounts: state.accounts.map(value => value.id === id ? { ...value, autoResetBeforeExpiry: false, autoResetPermissionId: randomUUID() } : value) };
      });
      this.notice(`已关闭 ${account.email} 的临期自动使用，不会再自动提交新的使用请求。`);
      return;
    }
    if (account.autoResetBeforeExpiry === true) {return;}
    if (this.autoResetConfirmations.has(id)) {throw new Error("该账号正在确认自动使用授权，请勿重复操作。");}
    const confirmation = Symbol(id);this.autoResetConfirmations.set(id, confirmation);
    try {
      const answer = await vscode.window.showWarningMessage(`为 ${account.email} 开启临期自动使用重置卡？`, {
        modal: true,
        detail: `账号/工作区：${account.accountId}\n到期前 1 小时内自动使用到期最早的可用重置卡，无需逐次确认；是否可重置以官方结果为准。\n此授权只针对该账号，可随时关闭。不会购买新卡。`,
      }, "允许自动使用");
      if (this.disposed || this.autoResetConfirmations.get(id) !== confirmation) {return;}
      if (answer !== "允许自动使用") {this.notice("已取消开启，未授权自动使用重置卡。");return;}
      await this.store.update(state => {
        const current = state.accounts.find(value => value.id === id);
        if (current?.accountId !== account.accountId || current.email !== account.email || current.organizationId !== account.organizationId) {throw new Error("账号信息已变化，请重新确认自动使用授权。");}
        if (current.autoResetPermissionId !== account.autoResetPermissionId) {throw new Error("自动使用授权已被其他窗口更新，请重新确认，未开启自动使用。");}
        return { ...state, accounts: state.accounts.map(value => value.id === id ? { ...value, autoResetBeforeExpiry: true, autoResetPermissionId: randomUUID() } : value) };
      });
      this.lastAutoResetCheck = 0;
      this.notice(`已允许 ${account.email} 在到期前 1 小时自动使用最早到期的重置卡；可随时关闭。`);
    } finally {if (this.autoResetConfirmations.get(id) === confirmation) {this.autoResetConfirmations.delete(id);}}
  }
  /** 由手动按钮确认并使用单卡，明确未执行重置时也刷新所选账号额度；输入本地账号/卡 ID；返回 void；未知结果或信息变化抛 Error，绝不自动重试。 */
  async useReset(id: string, creditId: string): Promise<void> {
    try {
      const result = await this.resetCards.use(id, creditId, async ({ account, credit }) => {
        const expiry = credit.expiresAt === null ? "无到期时间" : `${new Date((credit.expiresAt ?? 0) * 1000).toLocaleString("zh-CN", {year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",hour12:false,timeZone:"Asia/Shanghai"})}（北京时间）`;
        return await vscode.window.showWarningMessage(`为 ${account.email} 使用 1 张重置卡？`, {
          modal: true,
          detail: `账号/工作区：${account.accountId}\n到期时间：${expiry}\n只恢复这张卡覆盖的 Codex 额度。确认后消耗 1 张，无法撤销。不会购买新卡。`,
        }, "使用 1 张重置卡") === "使用 1 张重置卡";
      });
      const messages = { cancelled: "已取消，没有使用重置卡。", reset: "重置卡已使用，官方已重置符合条件的额度。", already_redeemed: "官方确认该操作此前已完成，没有重复使用。", no_credit: "官方返回没有可用重置卡，本次没有重置。", nothing_to_reset: "官方本次未执行重置，未消耗重置卡。请查看该账号的最新额度。" };
      this.notice(messages[result]);
      if (result === "reset" || result === "already_redeemed" || result === "nothing_to_reset") {
        try {
          const account = (await this.store.state()).accounts.find(value => value.id === id);
          if (account) {await this.refreshOne(account);}
        } catch {this.notice(`${messages[result]} 后续额度查询或本地读取失败，请稍后刷新；不要重复使用。`);}
      }
    } finally {this.changed.fire();}
  }
  /** 刷新启用账号，当前账号先查；includeResetCredits 默认为手动刷新卡片，自动批次将卡片移至维护；返回 void；存储失败传播。 */
  async refreshAll(includeResetCredits = true): Promise<void> {
    if (this.refreshing) {
      this.notice("额度刷新正在进行。");
      return;
    }
    this.refreshing = true;
    this.notice("正在查询官方额度…");
    try {
      const active = await this.activeId();
      const accounts = [...(await this.store.state()).accounts].sort((a, b) => Number(b.id === active) - Number(a.id === active));
      for (const account of accounts) {
        if (account.enabled || includeResetCredits) {
          await this.refreshOne(account, includeResetCredits);
          if (account.id === active) {this.lastCurrent = Date.now();}
        }
        this.changed.fire();
      }
      // 额度查询期间其他窗口可能删除账号，按最新列表查询重置卡。
      if (includeResetCredits) {await this.resetCards.refresh();}
      else {this.resetRefreshPending = true;}
      this.lastAll = Date.now();
      this.notice("额度已更新；查询失败的账号已显示具体原因。");
    } finally {
      this.refreshing = false;
    }
  }
  /** 是否可开始下一项低优先级维护；无输入；返回生命周期许可；无约定异常。 */
  private canMaintain(): boolean {
    return !this.disposed && !this.initializing && !this.switching && !this.reloading && !this.restoringWork;
  }
  /** 推进卡片维护；无输入；返回共享在途操作；错误显示后不传播。 */
  private maintain(): Promise<void> {
    if (!this.canMaintain()) {return Promise.resolve();}
    if (this.maintenanceWork) {return this.maintenanceWork;}
    const work = (async () => {
      const now = Date.now();
      if (now - this.lastAutoResetCheck >= 60000) {
        this.lastAutoResetCheck = now;
        if ((await this.store.state()).accounts.some(account => account.autoResetBeforeExpiry === true) && this.canMaintain()) {
          const result = await this.resetCards.autoUseExpiring();
          if (!this.canMaintain()) {return;}
          if (result.checked > 0) {this.changed.fire();}
          if (result.used > 0) {
            let refreshFailed = false;
            try {
              for (const account of (await this.store.state()).accounts.filter(account => account.autoResetBeforeExpiry === true)) {
                if (!this.canMaintain()) {return;}
                await this.refreshOne(account);
              }
            } catch {refreshFailed = true;}
            this.notice(`已自动使用 ${result.used} 张临近到期的重置卡${result.failed ? `；另有 ${result.failed} 个账号检查失败，请查看账号提示` : ""}${refreshFailed ? "；后续额度查询失败，请稍后刷新，勿重复使用" : ""}。`);
          }
        }
      }
      if (!this.canMaintain()) {return;}
      if (this.resetRefreshPending) {
        this.resetRefreshPending = false;
        await this.resetCards.refresh();
        if (!this.canMaintain()) {return;}
        this.changed.fire();
      }
    })().catch(error => {
      if (!this.disposed) {this.notice(error instanceof Error ? error.message : "后台维护失败，额度监控继续保留。");}
    }).finally(() => {if (this.maintenanceWork === work) {this.maintenanceWork = undefined;}});
    this.maintenanceWork = work;
    return work;
  }
  /** 检查本窗口的自动交接；无输入及返回；并行于额度检查，错误显示后不传播。 */
  private checkContextHandoff(): void {
    if (this.handoffCheck || !this.canMaintain()) {return;}
    this.handoffCheck = (async () => {
      if (await this.views.inUse() && this.canMaintain()) {await this.contextHandoff.tick();}
    })().catch(() => {
      if (!this.disposed) {this.notice("自动交接检查暂未完成，原任务记录已保留。");}
    }).finally(() => {this.handoffCheck = undefined;});
  }
  /** 切换账号；id 为目标，expectedId 仅自动切号使用，force 仅显式手动绕过页面就绪并重载；返回账号是否变化；存储、凭据及任务暂停错误传播。 */
  async switchAccount(id: string, expectedId?: string, force = false): Promise<boolean> {
    if (force && expectedId !== undefined) {throw new Error("强制切换仅允许手动操作，自动切号仍须通过页面检查。");}
    if (this.switching || this.reloading) {
      return false;
    }
    const source = expectedId !== undefined ? "自动切换" : force ? "手动强制切换" : "手动切换";
    let stage = "等待当前窗口就绪";
    this.trace(`${source}开始。`);
    this.switching = true;
    try {
      await this.contextHandoff.settled();
      if (force) {
        this.notice("正在强制切换，保留已保存的原对话记录…");
        await this.restoringWork?.catch(() => undefined);
        this.recoveryFailure = undefined;
      } else {
        await this.restoringWork;
      }
      if (expectedId !== undefined && !(await this.views.inUse())) {
        this.trace(`${source}取消：当前窗口没有打开 Codex。`);
        return false;
      }
      // 缺少桥接不能视为没有打开 Codex，否则会先改登录再跳过重载。
      // 明确关闭自动恢复时仍沿用手动换登录、由用户重载的行为。
      if (settings().autoResume && !force) {
        stage = "读取原窗口页面";
        await bridgeViews(expectedId === undefined);
      }
      // 在改登录之前保存原任务，不能在错误凭据写入后才尝试收集。
      if ((settings().autoResume || force) && (force || (await this.views.inUse()))) {
        stage = "保存原窗口页面";
        const ids = force ? await this.views.capture(true, true) : await this.views.capture(true);
        stage = "核对并保存原任务";
        this.trace(`${source}已保存原页面，开始核对原任务。`);
        await this.recovery.prepareReload(ids);
        this.trace(`${source}已核对并保存原任务。`);
      }
      stage = "保存账号切换结果";
      const switched = await withLock(
        this.store.directory,
        `credential-${id}`,
        async () =>
          withLock(this.store.directory, "switch", async () => {
            const active = await this.activeId();
            if (expectedId !== undefined && active !== expectedId) {
              return false;
            }
            if (active === id) {
              return false;
            }
            const state = await this.store.state();
            const account = state.accounts.find((item) => item.id === id);
            // 删除本地副本不会改变官方登录，自动切号还需确认两端仍在列表中。
            if (expectedId !== undefined && (!account || !state.accounts.some(item => item.id === expectedId))) {
              return false;
            }
            if (!account?.enabled) {
              throw new Error("目标账号不存在或已停用。");
            }
            let auth = await this.credentials.loadLocked(id);
            if (parseAuth(auth).account.id !== id) {throw new Error("目标账号凭据身份不匹配，未切换登录。");}
            const barrier = await this.agentJobs?.prepareCodexAuthSwitch(codexHome());
            try {
            await this.credentials.syncCurrentLocked();
            auth = await this.credentials.loadLocked(id);
            await this.store.backupAuth(codexHome());
            const oldAuth = await readFile(
              join(codexHome(), "auth.json"),
            ).catch((error: NodeJS.ErrnoException) => {
              if (error.code === "ENOENT") {
                return undefined;
              }
              throw error;
            });
            if (expectedId !== undefined && !(await this.views.inUse())) {
              return false;
            }
            await atomicJson(join(codexHome(), "auth.json"), auth);
            try {
              await this.store.update((current) => ({
                ...current,
                activeId: id,
                generation: randomUUID(),
                switchedAt: Date.now(),
              }));
            } catch (error) {
              if (oldAuth) {
                const restored = JSON.parse(
                  oldAuth.toString("utf8"),
                ) as unknown;
                await atomicJson(join(codexHome(), "auth.json"), restored);
              } else {
                await rm(join(codexHome(), "auth.json"), { force: true });
              }
              throw error;
            }
            return true;
            } finally {
              if (barrier) {await this.agentJobs?.finishCodexAuthSwitch(barrier);}
            }
          }),
      );
      if (!switched) {
        this.trace(`${source}未更改当前账号。`);
        if (force) {
          this.notice("当前已是目标账号，正在保留记录并强制重载本窗口…");
          await this.performReload(true);
          return false;
        }
        await this.views.cancelReload();
        this.notice("账号没有变化，无需重载。");
        return false;
      }
      this.trace(`${source}已写入账号切换结果。`);
      this.notice("账号已切换，正在准备重载并恢复原任务…");
      if (settings().autoResume || force) {
        stage = "准备重载窗口";
        await this.performReload(force);
      } else {
        this.notice("账号已切换；自动重载已关闭，请手动重载 VS Code。");
      }
      return true;
    } catch (error) {
      this.trace(`${source}失败，最后一步为“${stage}”。`);
      throw error;
    } finally {
      this.switching = false;
    }
  }
  /** 保存任务并重载当前官方运行窗口；无输入；完成返回 void；保存/命令失败传播。 */
  async reload(): Promise<void> {
    if (this.switching) {
      throw new Error("正在切号，请等待本次自动重载完成。");
    }
    await this.performReload();
  }
  /** 等待原恢复结束后保存快照并重载；force 由显式手动强制切号或 Antigravity 手动切号传入，保留旧页面并跳过就绪门槛；返回 void；保存、任务暂停及命令错误传播。 */
  private async performReload(force = false): Promise<void> {
    if (this.reloading) {
      return;
    }
    this.reloading = true;
    try {
      await this.contextHandoff.settled();
      if (force) {await this.restoringWork?.catch(() => undefined);} else {await this.restoringWork;}
      if (!force && !(await this.views.inUse())) {
        await this.views.cancelReload();
        this.reloading = false;
        this.notice("本窗口未打开 Codex，已跳过自动重载。");
        return;
      }
      const ids = force ? await this.views.capture(true, true) : await this.views.capture(true);
      await this.recovery.prepareReload(ids);
      if (!force && !(await this.views.inUse())) {
        await this.views.cancelReload();
        this.reloading = false;
        this.notice("Codex 页面已关闭，已跳过自动重载。");
        return;
      }
      this.trace("原窗口已准备就绪，正在请求 VS Code 重载当前窗口。");
      await vscode.commands.executeCommand("workbench.action.reloadWindow");
    } catch (error) {
      this.reloading = false;
      this.notice("自动重载失败，任务记录已保留，请手动重载 VS Code。");
      throw error;
    }
  }
  /** 一次本机检查；无输入；完成返回 void；异常由调用者显示，重复检查合并。 */
  private async tick(): Promise<void> {
    this.checkContextHandoff();
    if (
      this.ticking ||
      this.initializing ||
      this.disposed ||
      this.switching ||
      this.reloading
    ) {
      return;
    }
    this.ticking = true;
    let inUse = false;
    try {
      if (!(inUse = await this.views.inUse())) {
        return;
      }
      const options = settings();
      if (options.autoResume && this.recoveryPending && !this.restoringWork && Date.now() - this.lastCapture > 8000) {
        await this.restoreTasks().catch(() => undefined);
      }
      const state = await this.store.state();
      const active = await this.activeId();
      if (Date.now() - this.lastAuthCheck >= 60000) {
        this.lastAuthCheck = Date.now();
        if (state.accounts.some(account => account.id === active)) {
          try {await this.maintainLogin(active);}
          catch (error) {this.notice(error instanceof Error ? error.message : "当前账号登录续期检查失败。");}
        }
      }
      if (state.generation !== this.seenGeneration) {
        if (
          options.autoResume &&
          active &&
          active !== this.currentId &&
          active === state.activeId
        ) {
          await this.reload();
          return;
        }
        this.seenGeneration = state.generation;
      }
      if (active !== this.currentId) {
        this.currentId = active;
        this.accountObservedAt = Date.now();
        this.notice("检测到外部账号变化，请确保仅一个工具负责自动切号。");
      }
      const now = Date.now();
      if (
        !this.refreshing &&
        now - this.lastAll > options.refreshMinutes * 60000
      ) {
        await this.refreshAll(false);
      } else if (
        !this.refreshing &&
        now - this.lastCurrent > options.currentRefreshSeconds * 1000
      ) {
        const current = state.accounts.find((item) => item.id === active);
        if (current) {
          await this.refreshOne(current);
        }
        this.lastCurrent = Date.now();
      }
      // 页面快照失败只能阻止切号，不能挡住定时额度查询。
      if ((options.autoResume || options.autoSwitch) && now - this.lastCapture > 8000) {
        const quotaLimitedAt = await this.recovery.capture();
        const capturedState = await this.store.state();
        if ((await this.activeId()) !== active || capturedState.generation !== state.generation) {return;}
        if (typeof quotaLimitedAt === "number" && Number.isFinite(quotaLimitedAt) &&
          quotaLimitedAt > this.lastQuotaLimitAt && quotaLimitedAt > (capturedState.switchedAt ?? 0) &&
          quotaLimitedAt >= Math.max(this.accountObservedAt, Date.now() - 120000) && quotaLimitedAt <= Date.now()) {
          const current = capturedState.accounts.find(item => item.id === active);
          if (current && !this.refreshing) {
            this.lastQuotaLimitAt = quotaLimitedAt;
            if ((current.quota?.checkedAt ?? 0) < quotaLimitedAt) {
              await this.refreshOne(current);
              this.lastCurrent = Date.now();
            }
          }
        }
        if (options.autoResume) {await this.views.capture();}
        this.lastCapture = now;
      }
      const latest = await this.store.state();
      if ((await this.activeId()) !== active || latest.generation !== state.generation) {return;}
      const current = latest.accounts.find((item) => item.id === active);
      if (
        options.autoSwitch &&
        current &&
        !current.error &&
        !current.authRefreshFailure &&
        exhausted(current.quota, options.hourly, options.weekly) &&
        now - this.lastAutoFailure > 60000
      ) {
        // 切号前刷新候选，不能使用十分钟前的旧额度决定下一账号。
        if (now - this.lastAll > 30000) {
          await this.refreshAll(false);
        }
        const refreshed = await this.store.state();
        if ((await this.activeId()) !== active || refreshed.generation !== state.generation) {return;}
        const confirmed = refreshed.accounts.find(item => item.id === active);
        if (!confirmed || confirmed.error || confirmed.authRefreshFailure ||
          !exhausted(confirmed.quota, options.hourly, options.weekly)) {return;}
        const candidate = chooseNext(
          refreshed.accounts,
          active,
          options.hourly,
          options.weekly,
        );
        if (candidate) {
          await this.switchAccount(candidate.id, active);
        } else {
          this.lastAutoFailure = now;
          this.notice("当前账号已到阈值，但没有可用候选账号；已停止轮换。");
        }
      }
      this.changed.fire();
    } finally {
      this.ticking = false;
      const pendingMaintenance = this.maintenanceWork;
      const maintenance = this.maintain();
      // 无 Codex 页面时维持原有临期检查完成语义；活跃窗口的额度监控不等待维护。
      if (!inUse && !pendingMaintenance) {await maintenance;}
    }
  }
  /** 重载或手动恢复本窗口原页面与未完成任务；手动允许首次选择；返回 void；失败保留记录并传播。 */
  restoreTasks(manual = false): Promise<void> {
    if (!this.restoringWork && (this.switching || this.reloading)) {
      return Promise.reject(
        new Error("正在切号或重载，请等待本次恢复流程完成。"),
      );
    }
    if (!this.restoringWork) {
      const work = this.restoreOnce(manual).finally(() => {
        if (this.restoringWork === work) {
          this.restoringWork = undefined;
        }
      });
      this.restoringWork = work;
    }
    return this.restoringWork;
  }
  /** 串行恢复本窗口的页面和执行队列；输入是否手动触发；返回 void；失败保留记录并传播，不重入关闭页面。 */
  private async restoreOnce(manual: boolean): Promise<void> {
    this.recoveryFailure = undefined;
    this.notice("正在恢复原对话，等待页面和输入框就绪…");
    try {
      let pageError: Error | undefined;
      let opened = 0;
      if (manual || !this.restoredViews || await this.views.hasPendingRestore()) {
        try {opened = await this.views.restore(manual);}
        catch (error) {pageError = error instanceof Error ? error : new Error("原对话页面打开失败，记录已保留。");}
      }
      this.restoredViews = true;
      // 一个页面启动失败时，其余已就绪的原对话仍可收到继续。
      let resumed = 0;
      try {resumed = await this.recovery.restore();}
      catch (error) {
        if (pageError && error instanceof Error) {throw new Error(pageError.message + " " + error.message);}
        throw error;
      }
      if (pageError) {throw pageError;}
      if (manual || opened || resumed) {
        this.notice(
          opened || resumed
            ? `已打开 ${opened} 个原对话，继续 ${resumed} 个未完成任务。`
            : "没有保存的原任务；请先打开需要保留的 Codex 会话。",
        );
      } else {
        this.notice("准备就绪。");
      }
    } catch (error) {
      this.recoveryFailure =
        error instanceof Error ? error.message : "原对话恢复失败，记录已保留。";
      this.changed.fire();
      throw error;
    } finally {
      this.recoveryPending = await this.views.hasPendingRestore() || await this.recovery.retryable();
    }
  }
  /** 停止本窗口监控并释放连接；无参数；无返回；关闭错误不阻止 VS Code 退出。 */
  dispose(): void {
    this.disposed = true;
    this.contextHandoff.dispose();
    if (this.timer) {
      clearInterval(this.timer);
    }
    this.changed.dispose();
    void this.provider.close().catch(() => undefined);
  }
}
