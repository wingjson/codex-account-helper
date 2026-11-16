import { it, expect } from "vitest";
import { quotaStatus } from "../src/status";
it("标明 Plus/Pro 套餐，Pro 只显示周额度，未识别套餐不猜测", () => {
  const account = {
    id: "p",
    accountId: "p",
    email: "test@example.invalid",
    enabled: true,
    quota: { weekly: 100, checkedAt: Date.now() },
  };
  expect(quotaStatus({ ...account, planType: "pro" }).text).toBe(
    "$(pulse) Pro · 周 100%",
  );
  expect(quotaStatus({ ...account, planType: "pro" }).tooltip).not.toContain(
    "五小时",
  );
  expect(quotaStatus({ ...account, planType: "prolite" }).text).toBe(
    "$(pulse) Pro Lite · 周 100%",
  );
  expect(quotaStatus({ ...account, planType: "plus" }).text).toContain(
    "Plus · 5h 未知",
  );
  expect(quotaStatus(account).text).toContain("套餐待识别");
});
it("fresh quota does not hide a terminal login-renewal failure", () => {
  const status = quotaStatus({ id: "a", accountId: "workspace", email: "test@example.invalid", enabled: true, quota: { weekly: 90, checkedAt: Date.now() }, authRefreshFailure: { version: "fixture-version", message: "刷新凭据已失效，请重新登录" } });
  expect(status.text).toContain("$(warning)");
  expect(status.tooltip).toContain("刷新凭据已失效，请重新登录");
});
it("状态栏显示两档剩余额度，未知和错误不会伪装成0或新鲜数据", () => {
  const now = Date.now();
  const account = {
    id: "a",
    accountId: "workspace",
    email: "test@example.invalid",
    enabled: true,
    quota: { hourly: 67, weekly: 73, checkedAt: now, hourlyReset: Date.UTC(2099, 0, 2, 20) / 1000, weeklyReset: Date.UTC(2099, 6, 2, 20) / 1000 },
  };
  expect(quotaStatus(account, now).text).toBe(
    "$(pulse) 套餐待识别 · 5h 67% · 周 73%",
  );
  expect(quotaStatus(account, now).tooltip).toContain("五小时 67% · 重置 2099/01/03 04:00（北京时间）");
  expect(quotaStatus(account, now).tooltip).toContain("每周 73% · 重置 2099/07/03 04:00（北京时间）");
  expect(quotaStatus(undefined, now).text).toContain("未导入");
  expect(
    quotaStatus({ ...account, quota: { checkedAt: now } }, now).text,
  ).toContain("未知");
  const stale = quotaStatus({ ...account, error: "查询失败" }, now);
  expect(stale.text).toContain("$(warning)");
  expect(stale.tooltip).toContain("上次");
  expect(stale.tooltip).toContain("查询失败");
  expect(
    quotaStatus(
      { ...account, quota: { ...account.quota, checkedAt: now - 600001 } },
      now,
    ).text,
  ).toContain("$(history)");
});
