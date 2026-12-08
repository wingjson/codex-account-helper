/** 官方认证文件；用于安全存储、官方登录及用户选择的本机导出，不传到面板。 */
export interface AuthFile {
  /** 官方 ChatGPT 登录模式。 */ auth_mode: "chatgpt";
  /** ChatGPT 账号不使用 API key。 */ OPENAI_API_KEY: null;
  /** 官方令牌字段。 */ tokens: {
    id_token: string;
    access_token: string;
    refresh_token?: string;
    account_id: string;
  };
  /** 最近刷新时间，ISO 8601。 */ last_refresh?: string;
}
export interface Account {
  /** 邮箱、官方账号与组织组合得到的本地身份，不等于工作区 ID。 */ id: string;
  /** 官方工作区账号标识，供额度接口和 auth.json 使用。 */ accountId: string;
  /** 组织标识；没有组织声明时缺失。 */ organizationId?: string;
  /** 本地展示用邮箱。 */ email: string;
  /** 官方套餐类型，来自最近额度查询或导入身份声明；缺失表示待识别。 */ planType?: string;
  /** 是否参与自动轮换。 */ enabled: boolean;
  /** 已知额度；不存在表示未查询成功。 */ quota?: Quota;
  /** 官方订阅查询的最近快照；缺失表示尚未查询。 */ subscription?: Subscription;
  /** 面向用户的错误，不含原始服务响应。 */ error?: string;
  /** 某一凭据版本的不可恢复刷新失败；版本为 SHA-256，不含令牌；凭据变化后清除，阻止定时器重复使用已失效的刷新令牌。 */ authRefreshFailure?: {
    /** 失败时完整令牌集合的 SHA-256 版本，仅用于比较同一代凭据。 */ version: string;
    /** 已去除官方响应和凭据的中文错误，可直接展示。 */ message: string;
  };
  /** 当前账号的官方重置卡明细；未查询成功时缺失。 */ resetCredits?: ResetCredits;
  /** 重置卡查询错误，独立于额度错误，不影响账号轮换。 */ resetCreditsError?: string;
  /** 每张卡已确认或待核实的手动/授权自动使用尝试，供跨窗口去重；不含凭据。 */ resetAttempts?: ResetAttempt[];
  /** 仅用户单独授权的账号才会在卡片到期前一小时自动使用；缺失或 false 表示关闭。 */ autoResetBeforeExpiry?: boolean;
  /** 每次授权变更的随机版本，跨窗口阻止旧确认框覆盖后续关闭操作；尚未设置时缺失。 */ autoResetPermissionId?: string;
  /** 最近一次到期自动检查时间，Unix 毫秒；没有检查时缺失。 */ autoResetCheckedAt?: number;
  /** 最近一次到期自动检查或使用结果，不包含凭据。 */ autoResetMessage?: string;
}
/** 一张官方已发放的额度重置卡，不代表已获得使用授权。 */
export interface ResetCredit {
  /** 官方卡片唯一标识，仅用于选卡与幂等去重。 */ id: string;
  /** 官方重置类型；目前只允许使用 codex_rate_limits。 */ resetType: string;
  /** 官方卡片状态，未知值保留展示但不允许使用。 */ status: string;
  /** 官方发放 Unix 秒；缺失表示未提供。 */ grantedAt?: number;
  /** 官方到期 Unix 秒；null 表示明确无到期日，缺失表示未提供。 */ expiresAt?: number | null;
  /** 官方展示标题；缺失时使用本地通用名称。 */ title?: string;
}
/** 单账号一次只读查询得到的真实卡片总数与明细。 */
export interface ResetCredits {
  /** 官方可用总张数；明细可能被服务端截断，不能以数组长度代替。 */ availableCount: number;
  /** 官方返回的卡片明细，可能包含已使用或处理中状态。 */ credits: ResetCredit[];
  /** 本地成功查询时间，Unix 毫秒。 */ checkedAt: number;
}
/** 一次人工使用单卡的持久化记录；不确定响应不得换请求标识再次使用。 */
export interface ResetAttempt {
  /** 本次操作选择的官方卡片标识。 */ creditId: string;
  /** 官方 redeem_request_id 的 UUID，同一逻辑操作保持不变。 */ requestId: string;
  /** 提交前 pending；响应不确定为 unknown；明确结果为 finished。 */ state: "pending" | "unknown" | "finished";
  /** 操作创建时间，Unix 毫秒。 */ startedAt: number;
  /** 官方明确返回的结果；未确认时缺失。 */ outcome?: ResetOutcome;
  /** 只读明细已明确观察到此卡被使用，避免后续旧快照重新开放；不代表本次请求的官方结果。 */ observedRedeemed?: boolean;
  /** 是否由用户为该账号授权的到期策略提交；缺失或 false 表示手动操作。 */ automatic?: boolean;
}
/** 官方重置结果枚举；无卡和无需重置均不消耗卡。 */
export type ResetOutcome = "reset" | "already_redeemed" | "no_credit" | "nothing_to_reset";
export interface Quota {
  /** 五小时剩余百分比，缺失表示未知。 */ hourly?: number;
  /** 周剩余百分比，缺失表示无该窗口或未知。 */ weekly?: number;
  /** 五小时重置 Unix 秒。 */ hourlyReset?: number;
  /** 周重置 Unix 秒。 */ weeklyReset?: number;
  /** 成功查询本地时间，毫秒。 */ checkedAt: number;
}
/** 本期订阅信息，账期和额度重置是独立数据。 */
export interface Subscription {
  /** 官方本期结束时间，Unix 毫秒；接口没给日期时缺失。 */ periodEnd?: number;
  /** 官方确认本期结束后是否自动续费；缺失表示未知。 */ willRenew?: boolean;
  /** 最近一次订阅查询时间，Unix 毫秒。 */ checkedAt: number;
  /** 本次查询失败；仍可保留上次确认的日期供参考。 */ unavailable?: true;
}
/** 一次官方额度查询结果；套餐信息与窗口数据分别处理。 */
export interface Usage {
  /** 此次查询识别的真实额度窗口。 */ quota: Quota;
  /** 官方返回的套餐类型；接口缺失时由调用方使用身份声明。 */ planType?: string;
  /** 本轮订阅查询结果；未安排查询时缺失。 */ subscription?: Subscription;
}
export interface SessionState {
  /** 官方数据库中核对的日志路径，供自动交接读取；不传入账号面板。 */ rolloutPath?: string;
  /** 经官方 IPC 确认是否正在运行，缺失为未知。 */ running?: boolean;
  /** 会话业务状态。 */ outcome:
    | "active"
    | "interrupted"
    | "completed"
    | "stopped"
    | "paused"
    | "archived"
    | "unknown";
  /** 最近官方 turn 标识。 */ turnId?: string;
  /** 恢复时继承的工作目录。 */ cwd?: string;
  /** 持续目标的状态，不同于普通用户轮次。 */ goalStatus?: string;
  /** 官方错误事件明确表示额度中断。 */ quotaLimited?: boolean;
  /** 最近一次明确额度错误的官方事件时间，毫秒；无可信时间时缺失，普通后续事件不更新。 */ quotaLimitedAt?: number;
  /** 最近相关官方事件发生时间，毫秒。 */ lastEventAt?: number;
}
export interface RecoveryRecord {
  /** 原始官方会话标识。 */ id: string;
  /** 保存该会话的 VS Code 工作区键。 */ workspace: string;
  /** 捕获时最后已知轮次。 */ turnId?: string;
  /** 观察原轮次的 Unix 毫秒，较早发起的查询不能覆盖较新的观察。 */ observedAt?: number;
  /** 发送前持久化 sending，防止不确定结果自动重发。 */ phase:
    "pending" | "sending" | "confirmed";
  /** 已确认的继续轮次标识。 */ acceptedTurnId?: string;
  /** 此旧轮次已由助手为切号明确暂停并获得官方确认，区别于用户主动停止。 */ pausedByHelper?: boolean;
}

/** 判别外部 JSON 对象；输入任意数据；返回键值对象或 undefined；不抛异常。 */
export function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** 一个原会话在当前窗口中的位置；不含消息或凭据。 */
export interface SavedView {
  /** 页面所在的侧边栏或编辑区，恢复时保持该位置。 */ surface:
    "sidebar" | "editor";
  /** 原官方会话 ID。 */ id: string;
  /** VS Code 编辑器组列号。 */ column: number;
  /** 是否为当前窗口焦点所在的会话。 */ active: boolean;
}
/** 页面恢复与模型执行恢复分开，已完成任务也应恢复页面。 */
export interface ViewSnapshot {
  /** 已准备重载但尚未全部重新打开。 */ pending: boolean;
  /** 当前窗口实际打开的原会话。 */ items: SavedView[];
}
