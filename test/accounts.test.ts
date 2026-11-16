import { describe, it, expect } from "vitest";
import {
  parseAuth,
  parseQuota,
  chooseNext,
  mergeAccount,
  planType,
} from "../src/accounts";

const jwt = (value: unknown): string =>
  `e30.${Buffer.from(JSON.stringify(value)).toString("base64url")}.test-only`;
const auth = (id = "account-a") => ({
  tokens: {
    id_token: jwt({
      email: "test@example.invalid",
      "https://api.openai.com/auth": { chatgpt_account_id: id },
    }),
    access_token: "nonfunctional-test-token",
    refresh_token: "nonfunctional-refresh",
    account_id: id,
  },
  OPENAI_API_KEY: null,
});
describe("auth.json 与额度选择", () => {
  it("识别真实导出的 Pro Lite 套餐并按已知周额度轮换", () => {
    expect(planType("prolite")).toBe("prolite");
    const account = {
      ...parseAuth(auth()).account,
      planType: "prolite",
      quota: { weekly: 80, checkedAt: Date.now() },
    };
    expect(chooseNext([account], "other", 5, 0)?.id).toBe(account.id);
    expect(
      chooseNext(
        [{ ...account, quota: { hourly: 80, checkedAt: Date.now() } }],
        "other",
        5,
        0,
      ),
    ).toBeUndefined();
  });
  it("从官方身份声明读取套餐，重复导入更新套餐且保留排序与停用", () => {
    const data = auth();
    data.tokens.id_token = jwt({
      email: "test@example.invalid",
      "https://api.openai.com/auth": {
        chatgpt_account_id: "account-a",
        chatgpt_plan_type: "pro",
      },
    });
    const imported = parseAuth(data).account;
    expect(imported).toHaveProperty("planType", "pro");
    const [updated] = mergeAccount(
      [{ ...imported, planType: "plus", enabled: false }],
      imported,
    );
    expect(updated).toHaveProperty("planType", "pro");
    expect(updated?.enabled).toBe(false);
  });
  it("只有周额度的 Pro 可参与轮换，未知或耗尽周额度不能参与", () => {
    const now = Date.now();
    const base = parseAuth(auth()).account;
    const pro = {
      ...base,
      id: "pro",
      planType: "pro",
      quota: { weekly: 70, checkedAt: now },
    };
    expect(chooseNext([pro], "other", 5, 0, now)?.id).toBe("pro");
    expect(
      chooseNext(
        [{ ...pro, quota: { weekly: 0, checkedAt: now } }],
        "other",
        5,
        0,
        now,
      ),
    ).toBeUndefined();
    expect(
      chooseNext([{ ...pro, quota: { checkedAt: now } }], "other", 5, 0, now),
    ).toBeUndefined();
    expect(
      chooseNext([{ ...pro, planType: "plus" }], "other", 5, 0, now),
    ).toBeUndefined();
    expect(
      chooseNext(
        [{ ...pro, quota: { hourly: 80, checkedAt: now } }],
        "other",
        5,
        0,
        now,
      ),
    ).toBeUndefined();
  });
  it("保留官方 token 字段但展示对象不包含 token", () => {
    const parsed = parseAuth(auth());
    expect(parsed.account.accountId).toBe("account-a");
    expect(parsed.account.email).toBe("test@example.invalid");
    expect(JSON.stringify(parsed.account)).not.toContain("nonfunctional");
    expect(parsed.auth.tokens.access_token).toBe("nonfunctional-test-token");
  });
  it("拒绝缺失和非字符串 token，不回显用户输入", () => {
    for (const value of [
      {},
      { tokens: { access_token: "SECRET" } },
      { tokens: { id_token: 12, access_token: "SECRET" } },
    ]) {
      expect(() => parseAuth(value)).toThrow();
      try {
        parseAuth(value);
      } catch (error) {
        expect(String(error)).not.toContain("SECRET");
      }
    }
  });
  it("重复导入更新同一账号且保留停用状态", () => {
    const record = { ...parseAuth(auth()).account, enabled: false };
    const updated = mergeAccount([record], parseAuth(auth()).account);
    expect(updated).toHaveLength(1);
    expect(updated[0]?.enabled).toBe(false);
  });
  it("同一工作区内不同用户不覆盖凭据，官方 account_id 与本地身份分离", () => {
    const first = auth();
    const second = auth();
    second.tokens.id_token = jwt({
      email: "another@example.invalid",
      "https://api.openai.com/auth": { chatgpt_account_id: "account-a" },
    });
    const a = parseAuth(first);
    const b = parseAuth(second);
    expect(a.account.id).not.toBe(b.account.id);
    expect(mergeAccount([a.account], b.account)).toHaveLength(2);
  });
  it("按真实窗口识别五小时和周额度，不靠字段排列", () => {
    const quota = parseQuota({
      rate_limit: {
        primary_window: {
          used_percent: 30,
          limit_window_seconds: 604800,
          reset_at: 1900000000,
        },
        secondary_window: {
          used_percent: 90,
          limit_window_seconds: 18000,
          reset_at: 1800000000,
        },
      },
    });
    expect(quota.hourly).toBe(10);
    expect(quota.weekly).toBe(70);
    expect(quota.hourlyReset).toBe(1800000000);
  });
  it("缺失、异常和非有限额度不能转换成可用额度", () => {
    expect(parseQuota({}).hourly).toBeUndefined();
    expect(() =>
      parseQuota({
        rate_limit: {
          primary_window: { used_percent: -5, limit_window_seconds: 18000 },
        },
      }),
    ).toThrow();
  });
  it("跳过当前、停用、未知、过期和耗尽账号，无候选不循环", () => {
    const base = parseAuth(auth()).account;
    const now = Date.now();
    const records = [
      {
        ...base,
        id: "current",
        quota: { hourly: 1, weekly: 80, checkedAt: now },
      },
      {
        ...base,
        id: "disabled",
        enabled: false,
        quota: { hourly: 99, weekly: 99, checkedAt: now },
      },
      { ...base, id: "unknown" },
      {
        ...base,
        id: "stale",
        quota: { hourly: 99, weekly: 99, checkedAt: now - 3600000 },
      },
      {
        ...base,
        id: "usable",
        quota: { hourly: 40, weekly: 60, checkedAt: now },
      },
    ];
    expect(chooseNext(records, "current", 5, 0, now)?.id).toBe("usable");
    expect(
      chooseNext(records.slice(0, 4), "current", 5, 0, now),
    ).toBeUndefined();
  });
});

it("按保存顺序循环 1→2→3→4→1，不受最近使用时间影响", () => {
  const now = Date.now();
  const base = parseAuth(auth()).account;
  const records = [1, 2, 3, 4].map((n) => ({
    ...base,
    id: String(n),
    selectedAt: n * 100,
    quota: { hourly: 80, weekly: 80, checkedAt: now },
  }));
  let active = "1";
  const visits: string[] = [];
  for (let i = 0; i < 8; i++) {
    active = chooseNext(records, active, 5, 0, now)!.id;
    visits.push(active);
  }
  expect(visits).toEqual(["2", "3", "4", "1", "2", "3", "4", "1"]);
  records[1]!.enabled = false;
  records[2]!.quota.hourly = 0;
  expect(chooseNext(records, "1", 5, 0, now)?.id).toBe("4");
  expect(chooseNext([records[0]!], "1", 5, 0, now)).toBeUndefined();
});
