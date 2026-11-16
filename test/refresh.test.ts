import { it, expect, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type * as vscode from "vscode";
vi.mock("../src/cockpitCredentials", () => ({ CockpitCredentials: class { load = () => Promise.resolve(undefined); } }));
const ports = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("undici", () => ({ fetch: ports.fetch, EnvHttpProxyAgent: class { async close() {} }, ProxyAgent: class { async close() {} } }));
vi.mock("vscode", () => ({
  EventEmitter: class {
    event = () => ({ dispose() {} });
    fire() {}
    dispose() {}
  },
  workspace: {
    getConfiguration: () => ({
      get: (_key: string, fallback: unknown) => fallback,
    }),
    workspaceFolders: [],
  },
}));
import { Runtime } from "../src/runtime";
import { Provider } from "../src/provider";
import { parseAuth } from "../src/accounts";

it.each([
  { source: "接口套餐优先", claim: "plus", server: "pro" },
  { source: "缺失接口套餐时读取身份声明", claim: "pro", server: undefined },
  { source: "真实Pro Lite身份声明", claim: "prolite", server: undefined },
])(
  "两个窗口刷新串行读取新凭据并回填套餐：$source",
  async ({ claim, server }) => {
    const directory = await mkdtemp(join(tmpdir(), "helper-refresh-"));
    vi.stubEnv("CODEX_HOME", join(directory, "official"));
    ports.fetch.mockReset();
    const secrets = new Map<string, string>();
    const context = {
      globalStorageUri: { fsPath: directory },
      logUri: { fsPath: join(directory, "window1", "exthost", "helper") },
      secrets: {
        get: async (key: string) => secrets.get(key),
        store: async (key: string, value: string) => {
          secrets.set(key, value);
        },
      },
    } as unknown as vscode.ExtensionContext;
    const idToken = `e30.${Buffer.from(JSON.stringify({ email: "test@example.invalid", "https://api.openai.com/auth": { chatgpt_plan_type: claim } })).toString("base64url")}.fake`;
    const parsed = parseAuth({
      tokens: {
        id_token: idToken,
        access_token: `e30.${Buffer.from(JSON.stringify({ exp: 1 })).toString("base64url")}.fixture`,
        refresh_token: "r0",
        account_id: "account",
      },
    });
    let generation = 0;
    vi.spyOn(Provider.prototype, "listResetCredits").mockResolvedValue({availableCount:0,credits:[],checkedAt:Date.now()});
    vi.spyOn(Runtime.prototype, "activeId").mockResolvedValue("");
    ports.fetch.mockImplementation(async (url: string, options: { body?: string }) => {
      if (url.includes("oauth/token")) {
        expect(JSON.parse(options.body!).refresh_token).toBe(`r${generation}`);
        await new Promise(resolve => setTimeout(resolve, 35)); generation++;
        return new Response(JSON.stringify({ access_token: `e30.${Buffer.from(JSON.stringify({ exp: 4102444800 })).toString("base64url")}.fixture`, refresh_token: `r${generation}` }));
      }
      return new Response(JSON.stringify({ plan_type: server, rate_limit: { secondary_window: { used_percent: 10, limit_window_seconds: 604800 } } }));
    });
    const a = new Runtime(context);
    const b = new Runtime(context);
    try {
      await a.store.saveAuth(parsed.account.id, parsed.auth);
      await a.store.update((state) => ({
        ...state,
        accounts: [parsed.account],
      }));
      await Promise.all([a.refreshAll(), b.refreshAll()]);
      expect(generation).toBe(1);
      expect((await a.store.state()).accounts[0]?.error).toBeUndefined();
      expect((await a.store.state()).accounts[0]).toHaveProperty(
        "planType",
        server ?? claim,
      );
      expect((await a.store.state()).accounts[0]?.quota?.weekly).toBe(90);
      expect((await a.store.auth(parsed.account.id)).tokens.refresh_token).toBe(
        "r1",
      );
    } finally {
      a.dispose();
      b.dispose();
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
