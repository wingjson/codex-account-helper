import type { Account, AuthFile, Quota } from "./models";
import { record } from "./models";
import { createHash } from "node:crypto";

/** 校验官方套餐标识；输入外部声明；返回规范小写标识，未识别为 undefined；不抛异常。 */
export function planType(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = value.trim().toLowerCase();
  return [
    "free",
    "go",
    "plus",
    "pro",
    "prolite",
    "team",
    "business",
    "enterprise",
    "edu",
  ].includes(normalized)
    ? normalized
    : undefined;
}

/** 格式化套餐徽标；输入已识别标识或缺失；返回展示名称；不抛异常。 */
export function planLabel(value: string | undefined): string {
  if (value === "prolite") {
    return "Pro Lite";
  }
  return value ? value.charAt(0).toUpperCase() + value.slice(1) : "套餐待识别";
}

/** 判断当前已支持的 Pro 系列套餐；输入官方标识；返回是否按周额度展示与轮换；不抛异常。 */
export function isPro(value: string | undefined): boolean {
  return value === "pro" || value === "prolite";
}

/** 解码 JWT 的展示声明，不把解码当作服务器认证；输入 JWT；返回声明；格式错误抛中文 Error。 */
export function claims(token: string): Record<string, unknown> {
  try {
    const value = record(
      JSON.parse(
        Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"),
      ),
    );
    if (value) {
      return value;
    }
  } catch {
    /* 下方统一错误，不回显 token。 */
  }
  throw new Error("身份令牌格式无效，请重新导出 auth.json。");
}

/** 校验官方 auth.json；输入未知 JSON；返回展示元数据和独立凭据；无效时抛 Error，不回显输入。 */
export function parseAuth(value: unknown): {
  account: Account;
  auth: AuthFile;
} {
  const root = record(value);
  const tokens = record(root?.["tokens"]);
  const idToken = tokens?.["id_token"];
  const access = tokens?.["access_token"];
  const refresh = tokens?.["refresh_token"];
  if (
    typeof idToken !== "string" ||
    !idToken.trim() ||
    typeof access !== "string" ||
    !access.trim() ||
    idToken.length > 100000 ||
    access.length > 100000 ||
    (refresh !== undefined && (typeof refresh !== "string" || !refresh.trim()))
  ) {
    throw new Error("auth.json 缺少有效的登录令牌。");
  }
  const payload = claims(idToken);
  const authClaims = record(payload["https://api.openai.com/auth"]);
  const id = tokens?.["account_id"] ?? authClaims?.["chatgpt_account_id"];
  const email =
    payload["email"] ??
    record(payload["https://api.openai.com/profile"])?.["email"];
  if (typeof id !== "string" || !id.trim() || /[\r\n]/.test(id)) {
    throw new Error("auth.json 缺少有效的账号标识。");
  }
  const auth: AuthFile = {
    auth_mode: "chatgpt",
    OPENAI_API_KEY: null,
    tokens: { id_token: idToken, access_token: access, account_id: id },
  };
  if (typeof refresh === "string") {
    auth.tokens.refresh_token = refresh;
  }
  if (typeof root?.["last_refresh"] === "string") {
    auth.last_refresh = root["last_refresh"];
  }
  const displayEmail =
    typeof email === "string" && email.trim()
      ? email.trim()
      : `账号 ${id.slice(-6)}`;
  const organization =
    authClaims?.["organization_id"] ??
    authClaims?.["chatgpt_organization_id"] ??
    authClaims?.["org_id"];
  const organizationId =
    typeof organization === "string" ? organization : undefined;
  const identity = createHash("sha256")
    .update([displayEmail, id, organizationId].filter(Boolean).join("|"))
    .digest("hex");
  return {
    account: {
      id: identity,
      accountId: id,
      email: displayEmail,
      planType: planType(authClaims?.["chatgpt_plan_type"]),
      organizationId,
      enabled: true,
    },
    auth,
  };
}

/** 合并导入账号；参数为旧元数据与新账号；返回去重列表，保留已有停用/额度设置；不抛约定异常。 */
export function mergeAccount(
  accounts: Account[],
  incoming: Account,
): Account[] {
  const old = accounts.find((item) => item.id === incoming.id);
  return old
    ? accounts.map((item) =>
        item.id === incoming.id
          ? {
              ...item,
              email: incoming.email,
              planType: incoming.planType ?? item.planType,
              error: undefined,
            }
          : item,
      )
    : [...accounts, incoming];
}

/** 解析官方额度窗口；输入未知响应；返回真实窗口额度；异常数值抛 Error，缺失不当作 0。 */
export function parseQuota(value: unknown): Quota {
  const limits = record(record(value)?.["rate_limit"]);
  const quota: Quota = { checkedAt: Date.now() };
  for (const key of ["primary_window", "secondary_window"]) {
    const window = record(limits?.[key]);
    if (!window) {
      continue;
    }
    const used = window["used_percent"];
    const seconds = window["limit_window_seconds"];
    const reset = window["reset_at"];
    if (
      typeof used !== "number" ||
      !Number.isFinite(used) ||
      used < 0 ||
      used > 100
    ) {
      throw new Error("额度接口返回了无效百分比。");
    }
    if (seconds === 18000) {
      quota.hourly = 100 - used;
      if (typeof reset === "number" && Number.isFinite(reset)) {
        quota.hourlyReset = reset;
      }
    } else if (seconds === 604800) {
      quota.weekly = 100 - used;
      if (typeof reset === "number" && Number.isFinite(reset)) {
        quota.weeklyReset = reset;
      }
    }
  }
  return quota;
}

/** 判断当前额度是否触线；未知额度不触发；输入额度及阈值；返回布尔值；不抛异常。 */
export function exhausted(
  quota: Quota | undefined,
  hourly: number,
  weekly: number,
): boolean {
  return Boolean(
    quota &&
    ((quota.hourly !== undefined && quota.hourly <= hourly) ||
      (quota.weekly !== undefined && quota.weekly <= weekly)),
  );
}

/** 按数组中的持久化顺序从当前账号之后循环，跳过不可用候选；输入账号、当前身份及额度阈值/毫秒时间；无候选返回 undefined；不抛异常。 */
export function chooseNext(
  accounts: Account[],
  activeId: string,
  hourly: number,
  weekly: number,
  now = Date.now(),
): Account | undefined {
  const index = accounts.findIndex((item) => item.id === activeId);
  const ordered = [
    ...accounts.slice(index + 1),
    ...accounts.slice(0, index + 1),
  ];
  return ordered.find(
    (item) =>
      item.id !== activeId &&
      item.enabled &&
      !item.error &&
      !item.authRefreshFailure &&
      item.quota &&
      now - item.quota.checkedAt < 5 * 60000 &&
      (item.quota.hourly !== undefined
        ? item.quota.hourly > hourly
        : isPro(item.planType)) &&
      (item.quota.weekly !== undefined
        ? item.quota.weekly > weekly
        : !isPro(item.planType)),
  );
}
