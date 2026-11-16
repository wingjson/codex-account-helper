import type { Account } from "./models";
import { planLabel, isPro } from "./accounts";

/** 格式化当前账号的状态栏信息；输入账号和当前毫秒时间；返回纯文本及提示，未知值保留未知；无约定异常。 */
export function quotaStatus(
  account: Account | undefined,
  now = Date.now(),
): { text: string; tooltip: string } {
  if (!account) {
    return {
      text: "$(pulse) 额度未导入",
      tooltip: "当前账号尚未导入。点击打开账号管理。",
    };
  }
  const quota = account.quota;
  const percentage = (value: number | undefined): string =>
    value === undefined ? "未知" : `${Math.round(value * 10) / 10}%`;
  const stale = quota !== undefined && now - quota.checkedAt > 5 * 60000;
  const icon = account.error || account.authRefreshFailure ? "warning" : stale ? "history" : "pulse";
  const windows = [
    ...(isPro(account.planType) ? [] : [`5h ${percentage(quota?.hourly)}`]),
    `周 ${percentage(quota?.weekly)}`,
  ];
  const text = `$(${icon}) ${[planLabel(account.planType), ...windows].join(" · ")}`;
  const reset = (value: number | undefined): string =>
    value === undefined
      ? "未知"
      : `${new Date(value * 1000).toLocaleString("zh-CN", {year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",hour12:false,timeZone:"Asia/Shanghai"})}（北京时间）`;
  return {
    text,
    tooltip: [
      account.email,
      planLabel(account.planType),
      account.error || stale ? "以下为上次查询结果" : "当前账号剩余额度",
      ...(isPro(account.planType)
        ? []
        : [
            `五小时 ${percentage(quota?.hourly)} · 重置 ${reset(quota?.hourlyReset)}`,
          ]),
      `每周 ${percentage(quota?.weekly)} · 重置 ${reset(quota?.weeklyReset)}`,
      account.error ?? "",
      account.authRefreshFailure?.message ?? "",
      "点击打开账号管理",
    ]
      .filter(Boolean)
      .join("\n"),
  };
}
