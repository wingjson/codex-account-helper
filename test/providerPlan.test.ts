import { it, expect, vi } from "vitest";
const ports = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("undici", async (original) => ({
  ...(await original<typeof import("undici")>()),
  fetch: ports.fetch,
}));
import { Provider } from "../src/provider";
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
