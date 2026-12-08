import { it, expect, vi } from "vitest";
const ports = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("undici", async (original) => ({
  ...(await original<typeof import("undici")>()),
  fetch: ports.fetch,
}));
import { Provider } from "../src/provider";
import type { AuthFile } from "../src/models";
it.each(["pro", "prolite"])("官方查询返回套餐 %s 与真实额度", async (plan) => {
  const jwt = `e30.${Buffer.from(JSON.stringify({ email: "test@example.invalid" })).toString("base64url")}.fake`;
  ports.fetch.mockResolvedValue(
    new Response(
      JSON.stringify({
        plan_type: plan,
        rate_limit: {
          primary_window: { limit_window_seconds: 604800, used_percent: 20 },
        },
      }),
    ),
  );
  const provider = new Provider();
  try {
    const result = await provider.quota(
      {
        auth_mode: "chatgpt",
        OPENAI_API_KEY: null,
        tokens: { id_token: jwt, access_token: "fake", account_id: "test" },
      },
      async () => {},
    );
    expect(result).toHaveProperty("planType", plan);
    expect(result).toHaveProperty("quota.weekly", 80);
    expect(result).not.toHaveProperty("quota.hourly");
  } finally {
    await provider.close();
  }
});

it.each([200, 403])("keeps usage when the same-account billing endpoint returns %s", async (status) => {
  const auth: AuthFile = {auth_mode: "chatgpt", OPENAI_API_KEY: null, tokens: {
    id_token: "e30.e30.fixture", access_token: "fixture", account_id: "billing-account",
  }};
  const date = "2099-02-01T00:00:00Z";
  ports.fetch.mockReset()
    .mockResolvedValueOnce(new Response(JSON.stringify({plan_type: "plus", rate_limit: {
      primary_window: {limit_window_seconds: 18000, used_percent: 20},
    }})))
    .mockResolvedValueOnce(new Response(JSON.stringify({active_until: date, will_renew: true}), {status}));
  const provider = new Provider();
  try {
    const result = await provider.quota(auth, async () => {}, true);
    expect(result).toMatchObject({quota: {hourly: 80}, planType: "plus"});
    expect(ports.fetch).toHaveBeenLastCalledWith(
      "https://chatgpt.com/backend-api/subscriptions?account_id=billing-account",
      expect.objectContaining({headers: expect.objectContaining({"ChatGPT-Account-Id": "billing-account"})}),
    );
    expect(result.subscription).toMatchObject(status === 200
      ? {periodEnd: Date.parse(date), willRenew: true, checkedAt: expect.any(Number)}
      : {unavailable: true, checkedAt: expect.any(Number)});
  } finally {
    await provider.close();
  }
});
