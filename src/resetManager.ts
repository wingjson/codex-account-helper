import { randomUUID } from "node:crypto";
import { parseAuth } from "./accounts";
import { withLock } from "./coordination";
import type { Account, AuthFile, ResetAttempt, ResetCredit, ResetCredits, ResetOutcome } from "./models";
import type { Provider } from "./provider";
import type { Store } from "./store";

/** 手动使用前的账号和卡片快照，不含登录凭据。 */
export interface ResetPreview {
  /** 将消耗卡片的明确账号，不能由当前登录账号代替。 */ account: Account;
  /** 用户即将确认使用的那一张官方卡。 */ credit: ResetCredit;
}

/** 只读查询、人工确认使用与逐账号授权的到期策略；普通刷新不调用使用接口。 */
export class ResetManager {
  private readonly confirming = new Set<string>();
  /** 输入元数据存储、固定官方接口、凭据保存回调及可选毫秒时钟；无返回；不创建请求。 */
  constructor(private readonly store: Store, private readonly provider: Pick<Provider, "listResetCredits" | "consumeResetCredit">, private readonly onRefresh: (id: string, auth: AuthFile) => Promise<void>, private readonly clock: () => number = Date.now, private readonly loadAuth: (id: string) => Promise<AuthFile> = id => store.auth(id)) {}

  /** 读取明确账号；输入本地账号 ID；返回账号；不存在抛 Error。 */
  private async account(id: string): Promise<Account> {
    const account = (await this.store.state()).accounts.find(value => value.id === id);
    if (!account) {throw new Error("账号已不存在，请重新查询。");}
    return account;
  }
  /** 验证凭据属于所选身份；输入本地账号 ID；返回认证；不匹配或读取失败抛 Error。 */
  private async auth(id: string): Promise<AuthFile> {
    const auth = await this.loadAuth(id);
    if (parseAuth(auth).account.id !== id) {throw new Error("账号凭据身份不匹配，未使用重置卡。");}
    return auth;
  }
  /** 查询并持久化卡明细，调用方已持有凭据锁；输入账号 ID；返回官方明细；错误独立记入卡状态并传播。 */
  private async readLocked(id: string): Promise<ResetCredits> {
    try {
      await this.account(id);
      const cards = await this.provider.listResetCredits(await this.auth(id), auth => this.onRefresh(id, auth));
      await this.store.update(state => ({ ...state, accounts: state.accounts.map(account => account.id !== id ? account : {
        ...account, resetCredits: cards, resetCreditsError: undefined,
        resetAttempts: account.resetAttempts?.map(attempt => attempt.state !== "finished" && cards.credits.some(card => card.id === attempt.creditId && card.status === "redeemed") ? { ...attempt, state: "finished" as const, observedRedeemed: true } : attempt),
      }) }));
      return cards;
    } catch (error) {
      const message = error instanceof Error ? error.message : "重置卡查询失败。";
      await this.store.update(state => ({ ...state, accounts: state.accounts.map(account => account.id === id ? { ...account, resetCreditsError: message } : account) }));
      throw error;
    }
  }
  /** 仅查询全部或指定账号，包括停用账号；输入可选 ID；返回成功/失败数量；元数据或未知账号错误传播，查询失败留在各卡状态。 */
  async refresh(id?: string): Promise<{ succeeded: number; failed: number }> {
    const accounts = id ? [await this.account(id)] : (await this.store.state()).accounts;
    let succeeded = 0, failed = 0;
    for (const account of accounts) {
      try { await withLock(this.store.directory, `credential-${account.id}`, () => this.readLocked(account.id)); succeeded++; }
      catch { failed++; }
    }
    return { succeeded, failed };
  }
  /** 核对账号没有未知操作且所选卡仍可用；输入账号/最新明细/卡 ID；返回明确卡片；未知状态、过期、缺失到期信息或不支持类型抛 Error。 */
  private selected(account: Account, cards: ResetCredits, creditId: string): ResetCredit {
    if (account.resetAttempts?.some(attempt => attempt.state !== "finished")) {throw new Error("该账号有重置卡操作处理中或结果待核实，请先查询核实，勿重复使用。");}
    const card = cards.credits.find(value => value.id === creditId);
    if (cards.availableCount < 1 || card?.status !== "available" || card.resetType !== "codex_rate_limits" || card.expiresAt === undefined || (card.expiresAt !== null && (!Number.isFinite(new Date(card.expiresAt * 1000).getTime()) || card.expiresAt <= this.clock() / 1000))) {throw new Error("所选重置卡不可用或信息已变化，请重新查询。");}
    if (this.wasUsed(account, creditId)) {throw new Error("这张重置卡已经使用，未再次提交。");}
    return card;
  }
  /** 核对已知消费记录；输入账号与卡 ID；返回是否已使用；不抛异常。 */
  private wasUsed(account: Account, creditId: string): boolean {
    return account.resetAttempts?.some(attempt => attempt.creditId === creditId && (attempt.observedRedeemed === true || ["reset", "already_redeemed"].includes(attempt.outcome ?? ""))) ?? false;
  }
  /** 判断卡仍在到期前一小时内；输入卡片；返回明确未来到期的卡片类型收窄；不抛异常。 */
  private expiring(credit: ResetCredit): credit is ResetCredit & { expiresAt: number } {
    if (typeof credit.expiresAt !== "number" || !Number.isFinite(credit.expiresAt * 1000)) {return false;}
    const remaining = credit.expiresAt * 1000 - this.clock();
    return remaining > 0 && remaining <= 3600000;
  }
  /** 持久化某次尝试的最新状态；输入账号和完整尝试；无返回；文件错误传播，写入失败不得发起使用请求。 */
  private async attempt(id: string, value: ResetAttempt): Promise<void> {
    await this.store.update(state => ({ ...state, accounts: state.accounts.map(account => account.id !== id ? account : {
      ...account,
      ...(value.outcome === "reset" || value.outcome === "already_redeemed" ? { quota: undefined } : {}),
      resetAttempts: [...(account.resetAttempts ?? []).filter(attempt => attempt.requestId !== value.requestId), value],
    }) }));
  }
  /** 提交前原子保存操作身份并再次核对授权；输入账号/已选择卡/是否自动；返回 pending 记录；关闭策略、越过到期边界或未知记录时抛 Error，不发送请求。 */
  private async pending(id: string, credit: ResetCredit, automatic: boolean): Promise<ResetAttempt> {
    const value: ResetAttempt = { creditId: credit.id, requestId: randomUUID(), state: "pending", startedAt: this.clock(), automatic };
    await this.store.update(state => {
      if (!state.accounts.some(account => account.id === id)) {throw new Error("账号已不存在，未使用重置卡。");}
      return { ...state, accounts: state.accounts.map(account => {
        if (account.id !== id) {return account;}
        if (automatic && (account.autoResetBeforeExpiry !== true || !this.expiring(credit))) {throw new Error("自动使用授权已关闭或卡片已不在到期前一小时内，未提交。");}
        if (account.resetAttempts?.some(attempt => attempt.state !== "finished") || this.wasUsed(account, credit.id)) {throw new Error("该账号已有使用记录或待核实操作，已阻止重复使用。");}
        return { ...account, resetAttempts: [...(account.resetAttempts ?? []), value] };
      }) };
    });
    return value;
  }
  /** 在凭据锁内统一执行一次已授权使用；输入账号/卡/是否自动；返回明确官方结果；未知结果持久化且不重试。 */
  private async consumeLocked(id: string, credit: ResetCredit, automatic: boolean): Promise<ResetOutcome> {
    const auth = await this.auth(id);
    const attempt = await this.pending(id, credit, automatic);
    if (automatic) {
      const current = await this.account(id);
      if (current.autoResetBeforeExpiry !== true || !this.expiring(credit)) {
        await this.attempt(id, { ...attempt, state: "finished" });
        throw new Error("自动使用已关闭或卡片已不在到期前一小时内，未发送使用请求。");
      }
    } else if (typeof credit.expiresAt === "number" && credit.expiresAt * 1000 <= this.clock()) {
      await this.attempt(id, { ...attempt, state: "finished" });
      throw new Error("卡片在准备期间已到期，未发送使用请求。");
    }
    let outcome: ResetOutcome;
    try { outcome = await this.provider.consumeResetCredit(auth, credit.id, attempt.requestId); }
    catch {
      await this.attempt(id, { ...attempt, state: "unknown" }).catch(() => undefined);
      throw new Error("使用请求结果未确认，已保留原操作标识并阻止重复使用；请查询或到官方用量页核实。");
    }
    try {await this.attempt(id, { ...attempt, state: "finished", outcome });}
    catch {
      await this.attempt(id, { ...attempt, state: "unknown", outcome }).catch(() => undefined);
      throw new Error(outcome === "reset" || outcome === "already_redeemed" ? "官方已确认这次使用成功，但本地记录保存失败。请勿重复使用，请到官方核实。" : "官方已确认本次未使用重置卡，但本地记录保存失败，请先核实再操作。");
    }
    await this.readLocked(id).catch(() => undefined);
    return outcome;
  }
  /** 保存到期策略的可见检查结果；输入账号/中文消息；无返回；文件错误传播。 */
  private async autoStatus(id: string, message: string): Promise<void> {
    await this.store.update(state => ({ ...state, accounts: state.accounts.map(account => account.id === id ? { ...account, autoResetCheckedAt: this.clock(), autoResetMessage: message } : account) }));
  }
  /** 检查用户单独开启的账号；无输入；返回检查/成功/失败数量；文件读取错误传播，其它账号失败独立记录，绝不自动重试未知请求。 */
  async autoUseExpiring(): Promise<{ checked: number; used: number; failed: number }> {
    const accounts = (await this.store.state()).accounts.filter(account => account.autoResetBeforeExpiry === true);
    const result = { checked: 0, used: 0, failed: 0 };
    for (const initial of accounts) {
      result.checked++;
      try {
        const decision = await withLock(this.store.directory, `credential-${initial.id}`, async (): Promise<{ outcome?: ResetOutcome; message?: string }> => {
          let account = await this.account(initial.id);
          if (account.autoResetBeforeExpiry !== true || this.confirming.has(account.id)) {return {};}
          const last = account.resetAttempts?.filter(attempt => attempt.automatic).at(-1);
          if (last && this.clock() - last.startedAt < 60000) {return {};}
          const cards = await this.readLocked(account.id);
          account = await this.account(account.id);
          if (account.autoResetBeforeExpiry !== true) {return { message: "自动使用已关闭，未提交。" };}
          if (account.resetAttempts?.some(attempt => attempt.state !== "finished")) {return { message: "有使用结果待核实，自动使用已暂停。" };}
          const credit = cards.credits.filter((card): card is ResetCredit & { expiresAt: number } => this.expiring(card))
            .filter(card => card.status === "available" && card.resetType === "codex_rate_limits" && !this.wasUsed(account, card.id))
            .sort((a, b) => a.expiresAt - b.expiresAt || a.id.localeCompare(b.id))[0];
          if (!credit || cards.availableCount < 1) {return { message: "没有到期前一小时内可自动使用的卡。" };}
          this.selected(account, cards, credit.id);
          const outcome = await this.consumeLocked(account.id, credit, true);
          const messages = { reset: "已自动使用最早到期的重置卡，官方已重置符合条件的额度。", already_redeemed: "官方确认该操作此前已完成，没有重复使用。", no_credit: "官方返回没有可用重置卡，本次未重置。", nothing_to_reset: "官方暂不允许重置，未消耗卡；稍后继续检查。" };
          return { outcome, message: messages[outcome] };
        });
        if (decision.outcome === "reset") {result.used++;}
        if (decision.message) {await this.autoStatus(initial.id, decision.message);}
      } catch (error) {
        result.failed++;
        await this.autoStatus(initial.id, error instanceof Error ? error.message : "自动检查失败，请查询核实。").catch(() => undefined);
      }
    }
    return result;
  }
  /** 经宿主原生确认后使用指定账号单卡；输入账号/卡和确认回调；返回明确官方结果或 cancelled；未知结果持久化并抛 Error，绝不自动重试。 */
  async use(id: string, creditId: string, confirm: (preview: ResetPreview) => Promise<boolean>): Promise<ResetOutcome | "cancelled"> {
    if (this.confirming.has(id)) {throw new Error("该账号已有重置卡确认或使用操作，请勿重复点击。");}
    this.confirming.add(id);
    try {
      const initial = await this.account(id);
      if (initial.resetAttempts?.some(attempt => attempt.state !== "finished")) {throw new Error("该账号上次重置卡操作结果待核实，已阻止重复使用。");}
      const preview = await withLock(this.store.directory, `credential-${id}`, async (): Promise<ResetPreview> => {
        const cards = await this.readLocked(id), account = await this.account(id);
        return { account, credit: this.selected(account, cards, creditId) };
      });
      if (!(await confirm(preview))) {return "cancelled";}
      return await withLock(this.store.directory, `credential-${id}`, async () => {
        const cards = await this.readLocked(id), account = await this.account(id), credit = this.selected(account, cards, creditId);
        if (credit.expiresAt !== preview.credit.expiresAt || account.email !== preview.account.email || account.accountId !== preview.account.accountId || account.organizationId !== preview.account.organizationId) {throw new Error("账号或卡片信息已变化，请重新确认，未使用重置卡。");}
        return this.consumeLocked(id, credit, false);
      });
    } finally { this.confirming.delete(id); }
  }
}
