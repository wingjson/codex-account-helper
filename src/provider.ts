import { fetch, ProxyAgent, EnvHttpProxyAgent, type Dispatcher } from "undici";
import { parseAuth, parseQuota, claims, planType } from "./accounts";
import { record, type AuthFile, type Usage, type Subscription, type ResetCredits, type ResetOutcome } from "./models";
import { parseResetCredits } from "./resetCredits";
import { AuthRefreshError } from "./credentials";
import { windowsSystemProxy } from "./systemProxy";

const USAGE = "https://chatgpt.com/backend-api/wham/usage";
const SUBSCRIPTIONS = "https://chatgpt.com/backend-api/subscriptions";
const RESET_CREDITS = "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits";
const REFRESH = "https://auth.openai.com/oauth/token";
const CLIENT = "app_EMoamEEZ73f0CkXaXp7hrann";

/** 仅调用固定官方接口的客户端；代理使用 VS Code/环境已有配置。 */
export class Provider {
  private dispatcher: Promise<Dispatcher> | undefined;
  /** 输入可选现有代理 URL 和凭据协调策略（默认单次官方刷新）；构造客户端；无返回；代理格式错误抛 Error。 */
  constructor(private readonly proxy?: string, private readonly refreshStrategy: (auth: AuthFile, perform: (auth: AuthFile) => Promise<AuthFile>) => Promise<AuthFile> = (auth, perform) => perform(auth)) {}
  /** 显式 VS Code 代理优先；环境变量由 undici 处理，系统代理作为环境未配置时的后备。 */
  private connection(): Promise<Dispatcher> {
    return this.dispatcher ??= (async () => {
      if (this.proxy?.trim()) {return new ProxyAgent(this.proxy.trim());}
      const system = await windowsSystemProxy();
      return new EnvHttpProxyAgent({
        httpProxy: process.env["http_proxy"] || process.env["HTTP_PROXY"] || system,
        httpsProxy: process.env["https_proxy"] || process.env["HTTPS_PROXY"] || process.env["http_proxy"] || process.env["HTTP_PROXY"] || system,
      });
    })();
  }
  /** 查询额度及可选订阅；输入凭据、续期保存回调和是否查询订阅；返回快照；额度失败传播，订阅失败单独标记。 */
  async quota(
    auth: AuthFile,
    onRefresh: (value: AuthFile) => Promise<void>,
    includeSubscription = false,
  ): Promise<Usage> {
    let selected = auth;
    const response = await this.authorizedRead(auth, async updated => {
      await onRefresh(updated);
      selected = updated;
    }, USAGE, "额度");
    const body = await this.json(response);
    const usage: Usage = {
      quota: parseQuota(body),
      planType: planType(record(body)?.["plan_type"]),
    };
    if (includeSubscription) {
      try {usage.subscription = await this.subscription(selected);}
      catch {usage.subscription = {checkedAt: Date.now(), unavailable: true};}
    }
    return usage;
  }

  /** 按当前认证和明确账号查询官方账期；输入刚验证的凭据；返回账期信息；读取失败传播，不触发登录续期。 */
  private async subscription(auth: AuthFile): Promise<Subscription> {
    const url = new URL(SUBSCRIPTIONS);
    url.searchParams.set("account_id", auth.tokens.account_id);
    const response = await this.get(auth, url.href, "订阅");
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`官方订阅查询失败（HTTP ${response.status}）。`);
    }
    const row = record(await this.json(response));
    const end = row?.["active_until"];
    const periodEnd = typeof end === "string" ? Date.parse(end) : undefined;
    if (!row || (periodEnd !== undefined ? !Number.isFinite(periodEnd) : end != null) ||
      (periodEnd === undefined && typeof row["is_active"] !== "boolean")) {
      throw new Error("官方订阅账期格式无效。");
    }
    const renew = row["will_renew"];
    return {checkedAt: Date.now(), periodEnd, willRenew: typeof renew === "boolean" ? renew : undefined};
  }
  /** 只读查询账号重置卡；输入凭据与更新凭据回调；返回真实数量和明细；认证、网络和格式错误传播，不消耗卡片。 */
  async listResetCredits(auth: AuthFile, onRefresh: (value: AuthFile) => Promise<void>): Promise<ResetCredits> {
    return parseResetCredits(await this.json(await this.authorizedRead(auth, onRefresh, RESET_CREDITS, "重置卡")));
  }
  /** 人工确认后使用指定单卡；输入账号凭据、卡片 ID 和本次幂等请求 ID；返回官方明确结果；不重试、不刷新重放，未确认结果抛中文 Error。 */
  async consumeResetCredit(auth: AuthFile, creditId: string, requestId: string): Promise<ResetOutcome> {
    if (!creditId.trim() || !requestId.trim()) {throw new Error("使用重置卡需要明确的卡片与操作标识。");}
    try {
      const response = await fetch(`${RESET_CREDITS}/consume`, {
        method: "POST",
        headers: { ...this.headers(auth), "Content-Type": "application/json" },
        body: JSON.stringify({ redeem_request_id: requestId, credit_id: creditId }),
        dispatcher: await this.connection(),
        redirect: "error",
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) {await response.body?.cancel();throw new Error("未确认使用结果。");}
      const code = record(await this.json(response))?.["code"];
      if (code === "reset" || code === "already_redeemed" || code === "no_credit" || code === "nothing_to_reset") {return code;}
      throw new Error("未确认官方使用结果。");
    } catch {throw new Error("重置卡使用结果未确认，请刷新核实，勿重复使用。");}
  }
  /** 形成账号绑定的官方认证头；输入凭据；返回固定头字段；不抛约定异常。 */
  private headers(auth: AuthFile): Record<string, string> {
    return { Authorization: `Bearer ${auth.tokens.access_token}`, "ChatGPT-Account-Id": auth.tokens.account_id, Accept: "application/json", "User-Agent": "codex-account-helper/0.1.0" };
  }
  /** 为只读 GET 准备有效认证并至多在 401 后刷新重读一次；输入凭据、持久化回调、官方 URL 和展示名称；返回成功响应；认证或网络错误传播。 */
  private async authorizedRead(auth: AuthFile, onRefresh: (value: AuthFile) => Promise<void>, url: string, label: string): Promise<Awaited<ReturnType<typeof fetch>>> {
    let selected = auth;
    let refreshAttempted = false;
    const accessExpiry = (() => {
      try {
        return claims(auth.tokens.access_token)["exp"];
      } catch {
        return undefined;
      }
    })();
    if (
      typeof accessExpiry === "number" &&
        accessExpiry * 1000 < Date.now() + 30000
    ) {
      refreshAttempted = true;
      selected = await this.refreshStrategy(auth, value => this.refresh(value));
      await onRefresh(selected);
    }
    let response = await this.get(selected, url, label);
    if (
      response.status === 401 &&
      !refreshAttempted &&
      auth.tokens.refresh_token
    ) {
      await response.body?.cancel();
      selected = await this.refreshStrategy(auth, value => this.refresh(value));
      await onRefresh(selected);
      response = await this.get(selected, url, label);
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`官方${label}查询失败（HTTP ${response.status}）。`);
    }
    return response;
  }
  /** 获取官方只读响应；输入认证文件、固定接口 URL 与展示名称；返回响应；网络失败抛不含认证的中文 Error。 */
  private async get(auth: AuthFile, url: string, label: string): Promise<Awaited<ReturnType<typeof fetch>>> {
    try {
      return await fetch(url, {
        method: "GET",
        headers: this.headers(auth),
        dispatcher: await this.connection(),
        redirect: "error",
        signal: AbortSignal.timeout(15000),
      });
    } catch (error) {
      const cause = record(record(error)?.["cause"]);
      const code = cause?.["code"] ?? record(error)?.["code"];
      const known = ["ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "CERT_HAS_EXPIRED", "DEPTH_ZERO_SELF_SIGNED_CERT", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"];
      const detail = typeof code === "string" && known.includes(code) ? `（${code}）` : error instanceof Error && error.name === "TimeoutError" ? "（请求超时）" : "";
      throw new Error(`无法连接官方${label}接口${detail}，请检查现有代理和网络。`);
    }
  }
  /** 单次刷新官方凭据；输入旧认证文件；返回新认证文件；抛脱敏 AuthRefreshError，terminal 表示必须更换授权，网络或服务临时失败不标记失效。 */
  private async refresh(auth: AuthFile): Promise<AuthFile> {
    if (!auth.tokens.refresh_token) {
      throw new AuthRefreshError("登录缺少刷新凭据，请重新登录后导入 auth.json。", true);
    }
    let response: Awaited<ReturnType<typeof fetch>>;
    try {
      response = await fetch(REFRESH, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_id: CLIENT,
          grant_type: "refresh_token",
          refresh_token: auth.tokens.refresh_token,
        }),
        dispatcher: await this.connection(),
        redirect: "error",
        signal: AbortSignal.timeout(15000),
      });
    } catch {
      throw new AuthRefreshError("无法连接官方认证接口，登录刷新结果未确认，请稍后检查。", false);
    }
    if (!response.ok) {
      let code: string | undefined;
      try {
        const body = record(await this.json(response, 64 * 1024));
        const nested = record(body?.["error"]);
        const value = nested?.["code"] ?? body?.["code"] ?? body?.["error"];
        if (typeof value === "string") {code = value.toLowerCase();}
      } catch { /* 非 JSON 或超限响应没有可信失效码，不认定凭据失效，也不返回原文。 */ }
      if (code === "invalid_client") {throw new AuthRefreshError("官方拒绝登录刷新客户端配置，请检查助手认证配置。", false);}
      const terminal = ["invalid_grant", "invalid_refresh_token", "token_expired", "refresh_token_reused", "refresh_token_expired", "refresh_token_invalidated", "refresh_token_revoked"].includes(code ?? "");
      throw new AuthRefreshError(terminal
        ? "登录刷新凭据已失效或被使用，请重新登录后导入最新 auth.json。"
        : `登录刷新暂未成功（HTTP ${response.status}），请稍后检查。`, terminal);
    }
    try {
      const body = record(await this.json(response, 64 * 1024));
      return parseAuth({
        tokens: {
          id_token: body?.["id_token"] ?? auth.tokens.id_token,
          access_token: body?.["access_token"],
          refresh_token: body?.["refresh_token"] ?? auth.tokens.refresh_token,
          account_id: auth.tokens.account_id,
        },
        last_refresh: new Date().toISOString(),
      }).auth;
    } catch {throw new AuthRefreshError("官方登录刷新响应无效，凭据没有确认更新，请稍后检查。", false);}
  }
  /** 限制官方响应体尺寸；输入响应和可选字节上限（默认 2 MiB）；返回未知 JSON；超限/无效 JSON 抛中文 Error。 */
  private async json(
    response: Awaited<ReturnType<typeof fetch>>,
    maxBytes = 2 * 1024 * 1024,
  ): Promise<unknown> {
    if (!response.body) {
      throw new Error("官方接口返回了空响应。");
    }
    const reader = response.body.getReader();
    const parts: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const item = await reader.read();
        if (item.done) {
          break;
        }
        const chunk: unknown = item.value;
        if (!(chunk instanceof Uint8Array)) {
          throw new Error("官方接口返回了无效响应数据。");
        }
        size += chunk.length;
        if (size > maxBytes) {
          throw new Error("官方接口响应超出预期大小。");
        }
        parts.push(chunk);
      }
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
    try {
      return JSON.parse(Buffer.concat(parts).toString("utf8")) as unknown;
    } catch {
      throw new Error("官方接口未返回有效 JSON。");
    }
  }
  /** 释放代理连接；无参数；无返回；关闭失败通过 Promise 传播。 */
  async close(): Promise<void> {
    await (await this.dispatcher)?.close();
  }
}
