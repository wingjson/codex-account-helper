import * as vscode from "vscode";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { atomicJson, readJson, withLock } from "./coordination";
import { record } from "./models";
import { AntigravityNative, type AntigravityPort, type AntigravityQuota, type AntigravityStatus } from "./antigravityNative";

/** 已保存的 Antigravity 个人账号；此模型可发送到面板。 */
export interface AntigravityAccount {
  /** 邮箱和官方认证模式的 SHA-256 本地身份。 */ id: string;
  /** 原生安全存储与官方服务共同确认的邮箱。 */ email: string;
  /** 官方记录中的登录模式，切换时保持原值。 */ method: string;
  /** 最近保存此账号凭据的 Unix 毫秒。 */ savedAt: number;
  /** 官方面板确认的套餐名；未查到时缺失。 */ plan?: string;
  /** 最后一次确认的额度，用于在切换前查看历史数据。 */ quota?: AntigravityQuota;
  /** 当前账号最近一次查询额度失败。 */ quotaUnavailable?: true;
  /** 用户从 Google One 核对的到期日期，格式 YYYY-MM-DD。 */ subscriptionDate?: string;
}

/** Antigravity 的独立非敏感索引。 */
interface AccountState {
  /** 用户已保存的账号，保持添加顺序。 */ accounts: AntigravityAccount[];
  /** 已写入原生登录但尚待重新加载确认的目标；缺失表示无待确认切换。 */ pendingId?: string;
}

/** 只含展示信息的 Antigravity 账号状态。 */
export interface AntigravityView extends AccountState {
  /** 本窗口最近经官方服务确认的账号；尚未读取或未登录时缺失。 */ currentId?: string;
}

/** 校验当前原生个人账号记录；输入安全存储原文；返回身份元数据；格式异常抛脱敏 Error。 */
export function antigravityIdentity(raw: string): Pick<AntigravityAccount, "id" | "email" | "method"> {
  try {
    const value = record(JSON.parse(raw) as unknown), token = record(value?.["token"]);
    const email = value?.["id_token_email"], method = value?.["auth_method"];
    if (typeof email !== "string" || email.length > 320 || !/^[^\s@]+@[^\s@]+$/.test(email) ||
      method !== "consumer" || token?.["token_type"] !== "Bearer" ||
      typeof token?.["access_token"] !== "string" || !token["access_token"] ||
      typeof token["refresh_token"] !== "string" || !token["refresh_token"] ||
      typeof token["expiry"] !== "string" || !Number.isFinite(Date.parse(token["expiry"]))) {
      throw new Error();
    }
    return { id: createHash("sha256").update(email.toLowerCase() + "|" + method).digest("hex"), email, method };
  } catch {
    throw new Error("Antigravity 当前个人账号登录记录格式无效，请在官方插件重新登录后保存。");
  }
}

/** 管理 VS Code 版 Antigravity 的个人账号快照，凭据仅进 SecretStorage。 */
export class AntigravityAccounts {
  private readonly native: AntigravityPort;
  private readonly file: string;
  private currentId: string | undefined;
  private busy = false;

  /** 输入助手上下文、共享索引目录、展示回调及可选测试接口；无返回；不立即读取原生凭据，不抛约定异常。 */
  constructor(private readonly context: vscode.ExtensionContext, private readonly directory: string,
    private readonly notice: (message: string) => void, native?: AntigravityPort) {
    this.native = native ?? new AntigravityNative(() => context.extensionUri.fsPath);
    this.file = join(directory, "antigravity-accounts.json");
  }

  /** 读取并验证独立元数据；无输入；返回索引；格式、文件权限错误传播。 */
  private async state(): Promise<AccountState> {
    const state = await readJson<AccountState>(this.file, { accounts: [] });
    if (!state || !Array.isArray(state.accounts) || state.accounts.some(account =>
      !account || typeof account.id !== "string" || !/^[a-f0-9]{64}$/.test(account.id) ||
      typeof account.email !== "string" || typeof account.method !== "string" ||
      typeof account.savedAt !== "number" || !Number.isFinite(account.savedAt)) ||
      (state.pendingId !== undefined && !state.accounts.some(account => account.id === state.pendingId))) {
      throw new Error("Antigravity 账号索引格式无效，请保留文件后检查。");
    }
    return state;
  }

  /** 读取可展示状态；无输入；返回无凭据视图；索引错误传播。 */
  async view(): Promise<AntigravityView> {
    return { ...await this.state(), currentId: this.currentId };
  }

  /** 保存已验证的原生记录与展示信息；输入原文、索引和官方状态；返回更新结果，存储错误传播。 */
  private async save(raw: string, state: AccountState, status: AntigravityStatus, confirm: boolean): Promise<AntigravityAccount> {
    const identity = antigravityIdentity(raw);
    const known = state.accounts.find(value => value.id === identity.id);
    const account: AntigravityAccount = {
      ...known, ...identity, savedAt: Date.now(),
      plan: status.plan ?? known?.plan,
      quota: status.quota ?? known?.quota,
      quotaUnavailable: status.quotaUnavailable,
    };
    await this.context.secrets.store("antigravity.account." + account.id, raw);
    const accounts = known
      ? state.accounts.map(value => value.id === account.id ? account : value)
      : [...state.accounts, account];
    await atomicJson(this.file, { accounts, pendingId: confirm ? undefined : state.pendingId });
    return account;
  }

  /** 确认并保存当前登录；输入索引、是否只处理已保存账号、是否确认切换；返回原文和身份；不一致及存储错误传播。 */
  private async capture(state: AccountState, onlySaved = false, confirm = false): Promise<{ raw: string | null; account?: AntigravityAccount }> {
    const status = await this.native.status(true);
    const raw = await this.native.read();
    if (!status.email) {this.currentId = undefined; return { raw };}
    if (!raw) {throw new Error("Antigravity 原生登录与安全存储尚未同步，请稍后重新读取。");}
    const identity = antigravityIdentity(raw);
    if (identity.email.toLowerCase() !== status.email.toLowerCase()) {
      throw new Error("Antigravity 插件与安全存储的账号不一致，请先在官方侧栏核对登录。");
    }
    if (onlySaved && !state.accounts.some(account => account.id === identity.id)) {
      this.currentId = undefined;
      return { raw };
    }
    const account = await this.save(raw, state, status, confirm);
    this.currentId = account.id;
    return { account, raw };
  }

  /** 串行处理用户账号操作；输入异步操作；返回 void；重复点击拒绝，操作/锁错误传播。 */
  private async operate(action: () => Promise<void>): Promise<void> {
    if (this.busy) {throw new Error("正在处理 Antigravity 账号，请等待本次操作完成。");}
    this.busy = true;
    try {await withLock(this.directory, "antigravity-accounts", action);}
    finally {this.busy = false;}
  }

  /** 保存当前账号或刷新已保存账号；onlySaved 默认为 false；返回 void；身份和存储错误传播。 */
  async refresh(onlySaved = false): Promise<void> {
    await this.operate(async () => {
      const before = await this.state(), result = await this.capture(before, onlySaved, true);
      if (!result.account) {
        this.notice(onlySaved ? "请先登录并保存当前 Antigravity 账号。" : "Antigravity 尚未登录，请先在官方侧栏登录。");
        return;
      }
      if (before.pendingId && before.pendingId !== result.account.id) {
        this.notice("Antigravity 上次切换目标尚未生效。已按官方当前登录更新账号卡片。");
      } else if (onlySaved && result.account.quotaUnavailable) {
        this.notice("Antigravity 已确认当前账号，暂时查不到额度。");
      } else {
        this.notice(onlySaved ? "Antigravity 当前账号已更新。" : `已保存 Antigravity 账号 ${result.account.email}。`);
      }
    });
  }

  /** 更新该账号的手工订阅日期；输入保存的账号 ID；取消时原样返回；找不到账号或存储失败时抛 Error。 */
  async editSubscriptionDate(id: string): Promise<void> {
    const account = (await this.state()).accounts.find(value => value.id === id);
    if (!account) {throw new Error("该 Antigravity 账号尚未保存。");}
    const valid = (value: string): boolean => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {return false;}
      const date = new Date(value);
      return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
    };
    const value = await vscode.window.showInputBox({
      title: "填写 Antigravity 订阅到期日",
      prompt: "以 Google One 上的日期为准，清空后确认可移除记录。",
      placeHolder: "YYYY-MM-DD",
      value: account.subscriptionDate,
      validateInput: input => !input.trim() || valid(input.trim()) ? undefined : "请输入真实日期，格式 YYYY-MM-DD。",
    });
    if (value === undefined) {return;}
    const date = value.trim();
    if (date && !valid(date)) {throw new Error("Antigravity 订阅日期格式无效。");}
    await this.operate(async () => {
      const state = await this.state();
      const accounts = state.accounts.map(value => value.id === id ? {...value, subscriptionDate: date || undefined} : value);
      await atomicJson(this.file, {...state, accounts});
    });
    this.notice("Antigravity 订阅日期已更新。");
  }

  /** 保存当前身份后打开官方另一账号登录；无输入/返回；有在途任务或原生退出失败时拒绝。 */
  async add(): Promise<void> {
    await this.operate(async () => {
      const state = await this.state();
      if (state.pendingId) {throw new Error("上次 Antigravity 切换尚待确认，请先重载窗口或读取当前登录。");}
      const current = await this.capture(state);
      await this.native.assertIdle();
      if (current.account) {
        await this.native.signOut();
        if ((await this.native.status()).email) {throw new Error("Antigravity 尚未完成退出，请在官方侧栏检查。");}
      }
      this.currentId = undefined;
      await this.native.signIn();
      this.notice("已保存原账号。请在 Antigravity 官方侧栏登录另一个 Google 账号，完成后点击“保存当前账号”。");
    });
  }

  /** 手动切换到已保存的个人账号；输入本地身份；返回 void；任务运行、并发凭据变化、身份/重载错误传播。 */
  async switchAccount(id: string): Promise<void> {
    if (!/^[a-f0-9]{64}$/.test(id)) {throw new Error("Antigravity 账号标识无效。");}
    await this.operate(async () => {
      const state = await this.state();
      if (!state.accounts.some(account => account.id === id)) {throw new Error("该 Antigravity 账号尚未保存。");}
      if (state.pendingId) {throw new Error("上次 Antigravity 切换尚待确认，请先重载窗口或读取当前登录。");}
      const target = await this.context.secrets.get("antigravity.account." + id);
      if (!target || antigravityIdentity(target).id !== id) {throw new Error("Antigravity 账号凭据缺失或身份不匹配，请重新保存。");}
      const current = await this.capture(state);
      if (current.account?.id === id) {this.notice("当前已经是所选 Antigravity 账号。"); return;}
      await this.native.assertIdle();
      const captured = await this.state();
      await atomicJson(this.file, { ...captured, pendingId: id });
      try {await this.native.exchange(current.raw, target);}
      catch (error) {
        this.currentId = undefined;
        let after: string | null;
        try {after = await this.native.read();}
        catch {throw new Error("Antigravity 登录写入结果尚未确认，请重载窗口后读取当前登录。");}
        if (after !== null && antigravityIdentity(after).id === id) {
          throw new Error("Antigravity 目标登录已写入，请重载窗口后确认。");
        }
        await atomicJson(this.file, captured);
        throw error;
      }
      this.currentId = undefined;
      this.notice("Antigravity 目标登录已保存，正在重载本窗口，完成后将核对官方当前账号。");
      try {await this.native.reload();}
      catch {throw new Error("Antigravity 目标登录已保存，请手动重新加载 VS Code 窗口完成切换。");}
    });
  }

  /** 启动时更新已保存的当前账号并确认切换；无参数和返回；查询和存储错误传播。 */
  async refreshSavedCurrent(): Promise<void> {
    if (!(await this.state()).accounts.length) {return;}
    await this.operate(async () => {
      const state = await this.state();
      const result = await this.capture(state, true, true);
      if (state.pendingId && result.account) {
        this.notice(state.pendingId === result.account.id ? "Antigravity 已切换到所选账号。" : "Antigravity 上次切换目标尚未生效。");
      }
    });
  }
}
