import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthFile } from "../src/models";
const ports = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("undici", async original => ({ ...(await original<typeof import("undici")>()), fetch: ports.fetch }));
import { Provider } from "../src/provider";

const jwt = (expires: number) => `e30.${Buffer.from(JSON.stringify({ exp: expires, email: "fixture@example.invalid" })).toString("base64url")}.fixture`;
const auth = (): AuthFile => ({ auth_mode: "chatgpt", OPENAI_API_KEY: null, tokens: { id_token: jwt(4102444800), access_token: jwt(4102444800), refresh_token: "fixture-refresh", account_id: "account-fixture" } });
const providers: Provider[] = [];
const provider = () => { const value = new Provider(); providers.push(value); return value; };
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
beforeEach(() => { ports.fetch.mockReset(); });
afterEach(async () => { for (const value of providers.splice(0)) await value.close(); });

describe("banked reset official HTTP boundary", () => {
  it("reads the official count and each expiration without using a reset", async () => {
    ports.fetch.mockResolvedValue(json({ available_count: 3, credits: [
      { id: "credit-1", reset_type: "codex_rate_limits", status: "available", granted_at: "2026-10-01T00:00:00Z", expires_at: "2026-12-01T00:00:00Z", title: "Full reset" },
      { id: "credit-2", reset_type: "new-type", status: "new-status", expires_at: null },
      { id: "credit-3", reset_type: "codex_rate_limits", status: "redeemed" },
      { id: "credit-4", reset_type: "codex_rate_limits", status: "redeeming" },
    ] }));
    const result = await provider().listResetCredits(auth(), async () => {});
    expect(result.availableCount).toBe(3);expect(result.credits).toHaveLength(4);
    expect(result.credits[0]).toMatchObject({ id: "credit-1", resetType: "codex_rate_limits", status: "available", grantedAt: 1790812800, expiresAt: 1796083200, title: "Full reset" });
    expect(result.credits[1]).toMatchObject({ resetType: "new-type", status: "new-status", expiresAt: null });
    expect(result.credits[2]).not.toHaveProperty("expiresAt");expect(result.checkedAt).toBeGreaterThan(0);
    expect(ports.fetch).toHaveBeenCalledTimes(1);
    const [url, options] = ports.fetch.mock.calls[0]!;
    expect(url).toBe("https://chatgpt.com/backend-api/wham/rate-limit-reset-credits");
    expect(options).toMatchObject({ method: "GET", headers: { "ChatGPT-Account-Id": "account-fixture" }, redirect: "error" });
  });
  it("retains a count larger than the detail list and distinguishes an empty result", async () => {
    ports.fetch.mockResolvedValueOnce(json({ available_count: 5, credits: [] })).mockResolvedValueOnce(json({ available_count: 0, credits: [] }));
    const p = provider();expect((await p.listResetCredits(auth(), async () => {})).availableCount).toBe(5);
    expect((await p.listResetCredits(auth(), async () => {})).availableCount).toBe(0);
  });
  it.each([
    {}, { available_count: -1, credits: [] }, { available_count: 1.2, credits: [] },
    { available_count: 0, credits: null }, { available_count: 0 },
    { available_count: 1, credits: [{ id: "a", reset_type: "codex_rate_limits", status: "available", expires_at: "invalid-date" }] },
    { available_count: 1, credits: [{ id: "a", reset_type: "codex_rate_limits", status: "available", expires_at: "2026-02-30T00:00:00Z" }] },
  ])("rejects malformed card data instead of inventing zero cards: %j", async body => {
    ports.fetch.mockResolvedValue(json(body));await expect(provider().listResetCredits(auth(), async () => {})).rejects.toThrow();
  });
  it("refreshes authentication for a rejected read and retries only that GET", async () => {
    const updated = jwt(4102444900);const refreshed: AuthFile[] = [];
    ports.fetch.mockResolvedValueOnce(json({}, 401)).mockResolvedValueOnce(json({ access_token: updated })).mockResolvedValueOnce(json({ available_count: 1, credits: [] }));
    expect((await provider().listResetCredits(auth(), async value => { refreshed.push(value); })).availableCount).toBe(1);
    expect(ports.fetch.mock.calls.map(call => call[1].method ?? "GET")).toEqual(["GET", "POST", "GET"]);
    expect(ports.fetch.mock.calls[1]![0]).toBe("https://auth.openai.com/oauth/token");expect(refreshed[0]?.tokens.access_token).toBe(updated);
    expect(ports.fetch.mock.calls[2]![1].headers.Authorization).toBe(`Bearer ${updated}`);
  });
  it("refreshes an expired credential before the read and persists it once", async () => {
    const expired = auth();expired.tokens.access_token = jwt(1);const refreshed: AuthFile[] = [];
    ports.fetch.mockResolvedValueOnce(json({ access_token: jwt(4102444900) })).mockResolvedValueOnce(json({ available_count: 0, credits: [] }));
    await provider().listResetCredits(expired, async value => { refreshed.push(value); });
    expect(refreshed).toHaveLength(1);expect(refreshed[0]?.tokens.account_id).toBe("account-fixture");
    expect(ports.fetch.mock.calls.map(call => call[0])).toEqual(["https://auth.openai.com/oauth/token", "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits"]);
  });
  it("delegates an expiring active credential without submitting a helper OAuth POST", async () => {
    const expired = auth();expired.tokens.access_token = jwt(1);
    const updated = auth();updated.tokens.access_token = jwt(4102444900);
    const strategy = vi.fn(async (_value: AuthFile, _perform: (value: AuthFile) => Promise<AuthFile>) => updated);
    const p = new Provider(undefined, strategy);providers.push(p);
    const onRefresh = vi.fn(async () => {});
    ports.fetch.mockResolvedValue(json({ available_count: 0, credits: [] }));
    await p.listResetCredits(expired, onRefresh);
    expect(strategy).toHaveBeenCalledWith(expired, expect.any(Function));
    expect(onRefresh).toHaveBeenCalledWith(updated);
    expect(ports.fetch.mock.calls.map(call => call[1].method)).toEqual(["GET"]);
    expect(ports.fetch.mock.calls[0]![1].headers.Authorization).toBe(`Bearer ${updated.tokens.access_token}`);
  });
  it("delegates a rejected read once and retries only the GET with coordinated credentials", async () => {
    const updated = auth();updated.tokens.access_token = jwt(4102444900);
    const strategy = vi.fn(async (_value: AuthFile, _perform: (value: AuthFile) => Promise<AuthFile>) => updated);
    const p = new Provider(undefined, strategy);providers.push(p);
    ports.fetch.mockResolvedValueOnce(json({}, 401)).mockResolvedValueOnce(json({ available_count: 0, credits: [] }));
    await p.listResetCredits(auth(), async () => {});
    expect(strategy).toHaveBeenCalledOnce();
    expect(ports.fetch.mock.calls.map(call => call[1].method)).toEqual(["GET", "GET"]);
  });
  it("does not ask the refresh owner twice when it returns the same credential object", async () => {
    const expired = auth();expired.tokens.access_token = jwt(1);
    const strategy = vi.fn(async (value: AuthFile, _perform: (value: AuthFile) => Promise<AuthFile>) => value);
    const p = new Provider(undefined, strategy);providers.push(p);
    ports.fetch.mockResolvedValue(json({}, 401));
    await expect(p.listResetCredits(expired, async () => {})).rejects.toThrow(/401/);
    expect(strategy).toHaveBeenCalledOnce();expect(ports.fetch).toHaveBeenCalledOnce();
  });
  it("does not rotate an opaque access credential because the identity token is expired", async () => {
    const current = auth();current.tokens.id_token = jwt(1);current.tokens.access_token = "opaque-fixture-access";
    ports.fetch.mockResolvedValue(json({ available_count: 1, credits: [] }));
    const onRefresh = vi.fn(async () => {});
    expect((await provider().listResetCredits(current, onRefresh)).availableCount).toBe(1);
    expect(ports.fetch.mock.calls.map(call => call[1].method)).toEqual(["GET"]);
    expect(onRefresh).not.toHaveBeenCalled();
  });
  it.each(["invalid_grant", "invalid_refresh_token", "token_expired", "refresh_token_reused", "refresh_token_expired", "refresh_token_invalidated", "refresh_token_revoked"].flatMap(code => [400, 401].map(status => ({ code, status }))))("classifies terminal OAuth rejection $code at HTTP $status without returning provider body or replaying POST", async ({ code, status }) => {
    const expired = auth();expired.tokens.access_token = jwt(1);
    ports.fetch.mockResolvedValue(json({ error: { code, message: "private-fixture-token-and-body" } }, status));
    const failure = await provider().listResetCredits(expired, async () => {}).catch(error => error as Error & { terminal?: boolean });
    expect(failure).toMatchObject({ name: "AuthRefreshError", terminal: true });
    expect((failure as Error).message).not.toContain("private-fixture");
    expect(ports.fetch).toHaveBeenCalledOnce();
  });
  it.each([
    ["unknown machine code", JSON.stringify({ error: { code: "unknown_error", message: "private-fixture-token-and-body" } })],
    ["missing machine code", JSON.stringify({ detail: "private-fixture-token-and-body" })],
    ["HTML response", "<html>private-fixture-token-and-body</html>"],
  ])("keeps HTTP 401 with %s retryable without claiming the refresh token is invalid", async (_label, body) => {
    const expired = auth();expired.tokens.access_token = jwt(1);
    ports.fetch.mockResolvedValue(new Response(body, { status: 401 }));
    const failure = await provider().listResetCredits(expired, async () => {}).catch(error => error as Error & { terminal?: boolean });
    expect(failure).toMatchObject({ name: "AuthRefreshError", terminal: false });
    expect((failure as Error).message).not.toMatch(/private-fixture|失效|重新登录/);
    expect(ports.fetch).toHaveBeenCalledOnce();
  });
  it.each([400, 401])("reports invalid_client at HTTP %s as a retryable client configuration failure", async status => {
    const expired = auth();expired.tokens.access_token = jwt(1);
    ports.fetch.mockResolvedValue(json({ error: "invalid_client", error_description: "private-fixture-token-and-body" }, status));
    const failure = await provider().listResetCredits(expired, async () => {}).catch(error => error as Error & { terminal?: boolean });
    expect(failure).toMatchObject({ name: "AuthRefreshError", terminal: false });
    expect((failure as Error).message).toMatch(/客户端.*配置/);
    expect((failure as Error).message).not.toMatch(/private-fixture|凭据已失效|重新登录/);
    expect(ports.fetch).toHaveBeenCalledOnce();
  });
  it("keeps a temporary OAuth rejection retryable and redacts untrusted HTML", async () => {
    const expired = auth();expired.tokens.access_token = jwt(1);
    ports.fetch.mockResolvedValue(new Response("private-token-in-provider-html", { status: 503 }));
    const failure = await provider().listResetCredits(expired, async () => {}).catch(error => error as Error & { terminal?: boolean });
    expect(failure).toMatchObject({ name: "AuthRefreshError", terminal: false });
    expect((failure as Error).message).not.toContain("private-token");
    expect(ports.fetch).toHaveBeenCalledOnce();
  });
  it("recognizes the standard OAuth string error without exporting its description", async () => {
    const expired = auth();expired.tokens.access_token = jwt(1);
    ports.fetch.mockResolvedValue(json({ error: "invalid_grant", error_description: "private-fixture-token" }, 400));
    await expect(provider().listResetCredits(expired, async () => {})).rejects.toMatchObject({ name: "AuthRefreshError", terminal: true });
    expect(ports.fetch).toHaveBeenCalledOnce();
  });
  it("cancels an oversized OAuth error body at the authentication response limit", async () => {
    const expired = auth();expired.tokens.access_token = jwt(1);const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode("x".repeat(65537))); }, cancel });
    ports.fetch.mockResolvedValue(new Response(stream, { status: 503 }));
    await expect(provider().listResetCredits(expired, async () => {})).rejects.toMatchObject({ name: "AuthRefreshError", terminal: false });
    expect(cancel).toHaveBeenCalledOnce();expect(ports.fetch).toHaveBeenCalledOnce();
  });
  it("redacts a transport failure and never retries the OAuth POST", async () => {
    const expired = auth();expired.tokens.access_token = jwt(1);
    ports.fetch.mockRejectedValue(new Error("private-fixture-token"));
    const failure = await provider().listResetCredits(expired, async () => {}).catch(error => error as Error & { terminal?: boolean });
    expect(failure).toMatchObject({ name: "AuthRefreshError", terminal: false });
    expect((failure as Error).message).not.toContain("private-fixture");expect(ports.fetch).toHaveBeenCalledOnce();
  });
  it("does not make an unsuccessful read look like an empty balance", async () => {
    ports.fetch.mockResolvedValue(json({ detail: "private-body" }, 403));
    await expect(provider().listResetCredits(auth(), async () => {})).rejects.toThrow(/403/);
  });
  it.each(["reset", "already_redeemed", "no_credit", "nothing_to_reset"] as const)("sends one explicit card redemption and returns %s", async code => {
    ports.fetch.mockResolvedValue(json({ code, windows_reset: 2 }));
    const expired = auth();expired.tokens.access_token = jwt(1);
    expect(await provider().consumeResetCredit(expired, "chosen-card", "fixture-request-id")).toBe(code);
    expect(ports.fetch).toHaveBeenCalledTimes(1);
    const [url, options] = ports.fetch.mock.calls[0]!;
    expect(url).toBe("https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume");
    expect(options).toMatchObject({ method: "POST", headers: { "ChatGPT-Account-Id": "account-fixture", "Content-Type": "application/json" }, redirect: "error" });
    expect(JSON.parse(options.body)).toEqual({ credit_id: "chosen-card", redeem_request_id: "fixture-request-id" });
  });
  it.each([401, 403, 500])("never refreshes credentials or replays a redemption after HTTP %s", async status => {
    ports.fetch.mockResolvedValue(json({ detail: "private-body" }, status));
    await expect(provider().consumeResetCredit(auth(), "chosen-card", "same-request")).rejects.toThrow(/未确认|核实/);
    expect(ports.fetch).toHaveBeenCalledTimes(1);
  });
  it("does not replay a network failure or expose the original error", async () => {
    ports.fetch.mockRejectedValue(new Error("private-token-and-body"));
    const error = await provider().consumeResetCredit(auth(), "chosen-card", "same-request").catch(value => value as Error);
    expect(error.message).toMatch(/未确认|核实/);expect(error.message).not.toContain("private-token");expect(ports.fetch).toHaveBeenCalledTimes(1);
  });
  it.each([{ code: "unexpected" }, {}, { outcome: "reset" }])("rejects an unrecognized redemption response %j without replay", async body => {
    ports.fetch.mockResolvedValue(json(body));await expect(provider().consumeResetCredit(auth(), "chosen-card", "same-request")).rejects.toThrow(/未确认|核实/);
    expect(ports.fetch).toHaveBeenCalledTimes(1);
  });
  it("does not replay a redemption whose response is not valid JSON", async () => {
    ports.fetch.mockResolvedValue(new Response("private-invalid-json"));
    await expect(provider().consumeResetCredit(auth(), "chosen-card", "same-request")).rejects.toThrow(/未确认|核实/);
    expect(ports.fetch).toHaveBeenCalledTimes(1);
  });
  it("rejects missing card or operation identity before any network access", async () => {
    const p = provider();await expect(p.consumeResetCredit(auth(), "", "same-request")).rejects.toThrow();
    await expect(p.consumeResetCredit(auth(), "chosen-card", "")).rejects.toThrow();expect(ports.fetch).not.toHaveBeenCalled();
  });
});
