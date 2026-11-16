import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { claims, mergeAccount, parseAuth } from "./accounts";
import { atomicJson, withLock } from "./coordination";
import type { Account, AuthFile } from "./models";
import type { Store } from "./store";
import type { OwnedCredential } from "./cockpitCredentials";

/** 已净化的认证刷新错误；terminal 表示本代凭据不可自动重试。 */
export class AuthRefreshError extends Error {
  /** 输入可直接展示的中文错误及是否不可恢复；无返回；不抛约定异常。 */
  constructor(message: string, readonly terminal: boolean) {
    super(message);
    this.name = "AuthRefreshError";
  }
}

/** 形成不含令牌明文的代际版本；输入认证文件；返回 SHA-256；不抛约定异常。 */
export function authVersion(auth: AuthFile): string {
  return createHash("sha256").update(JSON.stringify([
    auth.tokens.account_id, auth.tokens.id_token, auth.tokens.access_token, auth.tokens.refresh_token ?? null,
  ])).digest("hex");
}

/** 优先读取访问令牌签发时间，仅缺少时采用刷新时间；输入认证；返回毫秒或 undefined；不以较晚文件时间覆盖较旧令牌，不抛异常。 */
function issuedAt(auth: AuthFile): number | undefined {
  let issued: number | undefined;
  try {
    const value = claims(auth.tokens.access_token)["iat"];
    if (typeof value === "number" && Number.isFinite(value)) {issued = value * 1000;}
  } catch { /* 非 JWT 访问令牌没有可比较的签发时间。 */ }
  const refreshed = auth.last_refresh ? Date.parse(auth.last_refresh) : NaN;
  return issued ?? (Number.isFinite(refreshed) ? refreshed : undefined);
}

/** 在明确知道候选较新时保留候选；输入首选与候选认证；返回较新或首选；时间未知或相同不猜测，不抛异常。 */
function newer(preferred: AuthFile, candidate: AuthFile): AuthFile {
  const first = issuedAt(preferred), second = issuedAt(candidate);
  return first !== undefined && second !== undefined && second > first ? candidate : preferred;
}

interface CurrentCredential {
  /** 当前官方认证对应的本地账号身份。 */ id: string;
  /** 仅保留在内存中的当前认证文件。 */ auth: AuthFile;
}

/** 协调官方当前认证与安全存储；所有刷新调用方先持有账号凭据锁，官方当前账号只由原生 Codex 刷新。 */
export class CredentialManager {
  /** 输入安全存储、官方 home、原生刷新及可选同身份外部凭据读取回调；无返回；默认不读取其它管理器或创建网络请求。 */
  constructor(private readonly store: Store, private readonly home: string, private readonly refreshActive: () => Promise<void>,
    private readonly readOwned: (account: Account) => Promise<OwnedCredential | undefined> = () => Promise.resolve(undefined)) {}

  /** 读取官方认证；无输入；返回当前认证或文件缺失时 undefined；损坏/权限错误抛不含正文的 Error。 */
  private async current(): Promise<CurrentCredential | undefined> {
    let raw: string;
    try {raw = await readFile(join(this.home, "auth.json"), "utf8");}
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {return undefined;}
      throw new Error("无法读取官方 Codex 登录凭据，请检查文件权限。");
    }
    try {
      const value = parseAuth(JSON.parse(raw.replace(/^\uFEFF/, "")) as unknown);
      return { id: value.account.id, auth: value.auth };
    } catch {throw new Error("官方 Codex 登录凭据格式无效，请重新登录。");}
  }

  /** 读取且核对安全存储身份；输入本地 ID；返回认证；读取失败或身份不符抛 Error。 */
  private async stored(id: string): Promise<AuthFile> {
    const auth = await this.store.auth(id);
    if (parseAuth(auth).account.id !== id) {throw new Error("账号凭据身份不匹配，未更新登录。");}
    return auth;
  }

  /** 同步已知账号的凭据及隔离标识；输入 ID 和认证；只有新代际清除旧失败，无返回；身份、存储错误传播。 */
  private async save(id: string, auth: AuthFile): Promise<void> {
    if (parseAuth(auth).account.id !== id) {throw new Error("更新后的凭据身份不匹配，未覆盖账号。");}
    const version = authVersion(auth);
    if (authVersion(await this.stored(id)) !== version) {await this.store.saveAuth(id, auth);}
    const account = (await this.store.state()).accounts.find(value => value.id === id);
    if (account?.authRefreshFailure && account.authRefreshFailure.version !== version) {
      await this.store.update(state => ({ ...state, accounts: state.accounts.map(value => value.id === id ? { ...value, authRefreshFailure: undefined } : value) }));
    }
  }

  /** 核对外部凭据所有者；输入已验证本地认证；返回匹配身份的外部快照或 undefined；身份错误与读取错误传播，不覆盖其它账号。 */
  private async owned(auth: AuthFile): Promise<OwnedCredential | undefined> {
    const account = parseAuth(auth).account;
    const snapshot = await this.readOwned(account);
    if (snapshot && parseAuth(snapshot.auth).account.id !== account.id) {throw new Error("外部登录凭据身份不匹配，未覆盖账号。");}
    return snapshot;
  }

  /** 调用方持有切号锁时选择官方/外部所有者的最新认证；输入 ID；返回认证、官方快照及续期所有权；身份/读取/存储错误传播。 */
  private async selectLocked(id: string): Promise<{ auth: AuthFile; current?: CurrentCredential; renewalManaged: boolean }> {
    const stored = await this.stored(id), current = await this.current();
    const owner = await this.owned(stored);
    let auth = current?.id === id ? current.auth : stored;
    if (owner) {auth = newer(newer(auth, stored), owner.auth);}
    await this.save(id, auth);
    return { auth, current, renewalManaged: owner?.renewalManaged === true };
  }

  /** 加载账号有效代际；输入 ID，调用方已持有账号凭据锁；返回认证；切号锁/身份/存储错误传播。 */
  async load(id: string): Promise<AuthFile> {
    return withLock(this.store.directory, "switch", async () => (await this.selectLocked(id)).auth);
  }

  /** 已持有账号和切号锁时读取最新目标认证；输入本地 ID；返回认证；外部/存储错误传播，不重复获取切号锁。 */
  async loadLocked(id: string): Promise<AuthFile> {
    return (await this.selectLocked(id)).auth;
  }

  /** 保存即将切走的当前账号；无输入，调用方必须已持有切号锁；无返回；已知身份的存储错误传播，未知账号不隐式导入。 */
  async syncCurrentLocked(): Promise<void> {
    const current = await this.current();
    if (current && (await this.store.state()).accounts.some(value => value.id === current.id)) {await this.selectLocked(current.id);}
  }

  /** 查找刷新期间外部更新的同身份凭据；输入 ID 和开始版本；返回新代际或 undefined；读写/身份错误传播。 */
  private async changed(id: string, version: string): Promise<AuthFile | undefined> {
    const stored = await this.stored(id), current = await this.current();
    const live = current?.id === id && authVersion(current.auth) !== version ? current.auth : undefined;
    const saved = authVersion(stored) !== version ? stored : undefined;
    const local = live && saved ? newer(live, saved) : live ?? saved;
    const owner = await this.owned(stored);
    const selected = owner ? newer(local ?? stored, owner.auth) : local;
    return selected && authVersion(selected) !== version ? selected : undefined;
  }

  /** 核对原生刷新确实产生有效新访问令牌；输入旧版本与新认证；无返回；未变化或已过期/无法确认有效性抛非终结 AuthRefreshError。 */
  private validNative(version: string, auth: AuthFile): void {
    if (authVersion(auth) === version) {throw new AuthRefreshError("官方 Codex 尚未更新登录凭据，请稍后重新检查登录。", false);}
    let expiry: unknown;
    try {expiry = claims(auth.tokens.access_token)["exp"];}
    catch {throw new AuthRefreshError("无法确认官方刷新后的访问令牌有效性，请重新检查登录。", false);}
    if (typeof expiry !== "number" || !Number.isFinite(expiry) || expiry * 1000 <= Date.now()) {
      throw new AuthRefreshError("官方刷新后的访问令牌仍已过期或缺少有效期，请重新检查登录。", false);
    }
  }

  /** 更新同代认证；输入使用时快照及非当前账号的刷新函数，调用方已持有账号锁；返回最终代际；终结失败按版本隔离，网络错误仅传播。 */
  async refresh(auth: AuthFile, perform: (auth: AuthFile) => Promise<AuthFile>): Promise<AuthFile> {
    const id = parseAuth(auth).account.id;
    return withLock(this.store.directory, "switch", async () => {
      const selected = await this.selectLocked(id), version = authVersion(selected.auth);
      if (version !== authVersion(auth)) {return selected.auth;}
      const failure = (await this.store.state()).accounts.find(value => value.id === id)?.authRefreshFailure;
      if (failure?.version === version) {throw new AuthRefreshError(failure.message, true);}
      if (selected.renewalManaged) {
        let expiry: unknown;
        try {expiry = claims(selected.auth.tokens.access_token)["exp"];}
        catch { /* 不能确认有效期时等待所有者，不提交另一份刷新令牌。 */ }
        if (typeof expiry === "number" && Number.isFinite(expiry) && expiry * 1000 > Date.now() + 30000) {return selected.auth;}
        throw new AuthRefreshError("此账号由 Cockpit 自动续期，尚未取得新的有效凭据；请保持 Cockpit 运行后再检查。", false);
      }
      let updated: AuthFile;
      try {
        if (selected.current?.id === id) {
          await this.refreshActive();
          const current = await this.current();
          if (current?.id !== id) {throw new AuthRefreshError("刷新期间当前账号身份已变化，未覆盖登录。", false);}
          this.validNative(version, current.auth);
          updated = current.auth;
        } else {
          updated = parseAuth(await perform(selected.auth)).auth;
          if (parseAuth(updated).account.id !== id) {throw new AuthRefreshError("刷新后的账号身份不匹配，未覆盖凭据。", false);}
        }
      } catch (error) {
        const external = await this.changed(id, version);
        if (external) {
          if (selected.current?.id === id) {this.validNative(version, external);}
          await this.save(id, external);
          return external;
        }
        const current = await this.current();
        if (error instanceof AuthRefreshError && error.terminal && authVersion(await this.stored(id)) === version &&
          (current ? authVersion(current.auth) : undefined) === (selected.current ? authVersion(selected.current.auth) : undefined)) {
          await this.store.update(state => ({ ...state, accounts: state.accounts.map(value => value.id === id ? { ...value, authRefreshFailure: { version, message: error.message } } : value) }));
        }
        throw error;
      }
      const external = await this.changed(id, version);
      if (external) {updated = external;}
      await this.save(id, updated);
      return updated;
    });
  }

  /** 导入用户明确选择的认证；输入文件路径；返回合并后的账号；文件/身份/锁错误传播，不回显正文，不覆盖已知较新凭据。 */
  async importFile(file: string): Promise<Account> {
    if ((await stat(file)).size > 1024 * 1024) {throw new Error("认证文件超过 1 MB，已拒绝导入。");}
    let parsed: ReturnType<typeof parseAuth>;
    try {parsed = parseAuth(JSON.parse((await readFile(file, "utf8")).replace(/^\uFEFF/, "")) as unknown);}
    catch {throw new Error("文件不是有效的 Codex 认证 JSON。");}
    const id = parsed.account.id;
    return withLock(this.store.directory, `credential-${id}`, () => withLock(this.store.directory, "switch", async () => {
      const state = await this.store.state(), current = await this.current();
      let selected = parsed.auth;
      if (state.accounts.some(value => value.id === id)) {selected = newer(selected, await this.stored(id));}
      if (current?.id === id) {selected = newer(selected, current.auth);}
      const latest = await this.current();
      if (current?.id === id && latest?.id === id) {
        if (authVersion(latest.auth) !== authVersion(current.auth)) {selected = newer(latest.auth, selected);}
        if (authVersion(selected) !== authVersion(latest.auth)) {await atomicJson(join(this.home, "auth.json"), selected);}
      }
      await this.store.saveAuth(id, selected);
      const account = parseAuth(selected).account;
      const version = authVersion(selected);
      await this.store.update(value => ({ ...value, accounts: mergeAccount(value.accounts, account).map(item => item.id === id && item.authRefreshFailure?.version !== version ? { ...item, authRefreshFailure: undefined } : item) }));
      return account;
    }));
  }
}
