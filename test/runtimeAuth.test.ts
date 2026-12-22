import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as vscode from "vscode";
import { parseAuth } from "../src/accounts";
import type { AuthFile } from "../src/models";

const ports = vi.hoisted(() => ({ native: vi.fn(), fetch: vi.fn(), owned: vi.fn(), exportDialog: vi.fn(), command: vi.fn(), confirm: vi.fn() }));
vi.mock("vscode", () => ({
  window: { showOpenDialog: ports.exportDialog, showWarningMessage: ports.confirm },
  commands: { executeCommand: ports.command },
  EventEmitter: class { event = () => ({ dispose() {} }); fire() {} dispose() {} },
  workspace: { workspaceFolders: [], getConfiguration: () => ({ get: (key: string, fallback: unknown) => key === "autoResumeEnabled" ? false : fallback }) },
}));
vi.mock("../src/bridge", () => ({ refreshOfficialAuth: ports.native, bridgeViews: async () => [] }));
vi.mock("../src/cockpitCredentials", () => ({ CockpitCredentials: class { load = ports.owned; } }));
vi.mock("undici", () => ({ fetch: ports.fetch, EnvHttpProxyAgent: class { async close() {} }, ProxyAgent: class { async close() {} } }));
import { Runtime } from "../src/runtime";
import { Provider } from "../src/provider";

let root = "", home = "";
const runtimes: Runtime[] = [];
const makeAuth = (name: string, generation: number, expires = 4102444800): AuthFile => parseAuth({
  tokens: {
    id_token: `e30.${Buffer.from(JSON.stringify({ email: `${name}@example.invalid` })).toString("base64url")}.fixture`,
    access_token: `e30.${Buffer.from(JSON.stringify({ exp: expires, iat: 1800000000 + generation })).toString("base64url")}.fixture`,
    refresh_token: `fixture-${name}-r${generation}`, account_id: `fixture-${name}`,
  }, last_refresh: new Date((1800000000 + generation) * 1000).toISOString(),
}).auth;
const official = () => join(home, "auth.json");
const saveOfficial = (auth: AuthFile) => writeFile(official(), JSON.stringify(auth));

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "helper-auth-runtime-")); home = join(root, "home");
  await mkdir(home); vi.stubEnv("CODEX_HOME", home); vi.clearAllMocks();
  ports.owned.mockResolvedValue(undefined);
  ports.confirm.mockReset().mockResolvedValue("删除账号");
  ports.exportDialog.mockReset().mockResolvedValue([{ fsPath: root }]);
  vi.spyOn(Provider.prototype, "quota").mockResolvedValue({ quota: { weekly: 90, checkedAt: Date.now() } });
  vi.spyOn(Provider.prototype, "listResetCredits").mockResolvedValue({ availableCount: 0, credits: [], checkedAt: Date.now() });
  ports.native.mockImplementation(async () => { await saveOfficial(makeAuth("a", 2)); });
  ports.fetch.mockImplementation(async () => new Response("{}"));
});
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) runtime.dispose();
  vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true });
});

async function setup() {
  const secrets = new Map<string, string>();
  const context = {
    globalStorageUri: { fsPath: join(root, "store") }, logUri: { fsPath: join(root, "window", "exthost", "helper") },
    secrets: {
      get: async (key: string) => secrets.get(key),
      store: async (key: string, value: string) => { secrets.set(key, value); },
      delete: async (key: string) => { secrets.delete(key); },
    },
  } as unknown as vscode.ExtensionContext;
  const runtime = new Runtime(context); runtimes.push(runtime);
  vi.spyOn(runtime.views, "inUse").mockResolvedValue(false);
  const a = parseAuth(makeAuth("a", 0)), b = parseAuth(makeAuth("b", 0));
  await runtime.store.saveAuth(a.account.id, a.auth); await runtime.store.saveAuth(b.account.id, b.auth);
  await runtime.store.update(state => ({ ...state, accounts: [a.account, b.account] }));
  return { runtime, a, b, context };
}

it("confirms the saved Codex identity, deletes only its local copy and preserves official auth", async () => {
  const {runtime, a, b, context} = await setup(); await saveOfficial(a.auth);
  await runtime.store.update(state => ({...state, activeId: a.account.id, generation: "unchanged"}));
  await runtime.deleteAccount("codex", a.account.id);
  expect(ports.confirm).toHaveBeenCalledWith(expect.stringContaining(a.account.email),
    expect.objectContaining({modal: true, detail: expect.stringContaining(a.account.accountId)}), "删除账号");
  expect(await runtime.store.state()).toEqual({accounts: [b.account], generation: "unchanged"});
  expect(await context.secrets.get("account." + a.account.id)).toBeUndefined();
  expect(await runtime.store.auth(b.account.id)).toEqual(b.auth);
  expect(JSON.parse(await readFile(official(), "utf8"))).toEqual(a.auth);
  expect(ports.command).not.toHaveBeenCalled();
  await runtime.refreshAll();
  expect(vi.mocked(Provider.prototype.quota).mock.calls.map(([auth]) => auth)).toEqual([b.auth]);
  await expect(runtime.deleteAccount("codex", a.account.id)).rejects.toThrow("不存在");
  expect(ports.confirm).toHaveBeenCalledOnce();
});

it("cancels deletion without changes and only deletes the confirmed provider for matching IDs", async () => {
  const {runtime, a, b} = await setup();
  const id = a.account.id;
  vi.spyOn(runtime.antigravity, "view").mockResolvedValue({accounts: [{id, email: "google@example.invalid", method: "consumer", savedAt: 1}]});
  const remove = vi.spyOn(runtime.antigravity, "deleteAccount").mockResolvedValue(undefined);
  ports.confirm.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined);
  await runtime.deleteAccount("codex", id);
  await runtime.deleteAccount("antigravity", id);
  expect(remove).not.toHaveBeenCalled();
  expect(ports.confirm.mock.calls[1]?.[0]).toContain("google@example.invalid");
  await runtime.deleteAccount("antigravity", id);
  expect(remove).toHaveBeenCalledExactlyOnceWith(id);
  expect((await runtime.store.state()).accounts).toEqual([a.account, b.account]);
  expect(await runtime.store.auth(id)).toEqual(a.auth);
});

it("can remove a disabled account with a missing secret and warns about unresolved reset records", async () => {
  const {runtime, a, b, context} = await setup();
  await runtime.store.update(state => ({...state, accounts: [a.account, {...b.account, enabled: false,
    resetAttempts: [{creditId: "card", requestId: "request", startedAt: 1, state: "unknown"}]}]}));
  await context.secrets.delete("account." + b.account.id);
  await runtime.deleteAccount("codex", b.account.id);
  expect(ports.confirm.mock.calls[0]?.[1].detail).toContain("重置卡使用结果待核实");
  expect((await runtime.store.state()).accounts).toEqual([a.account]);
});

it.each(["source", "target"])("cancels an automatic switch when its %s was removed", async removed => {
  const {runtime, a, b} = await setup(); await saveOfficial(a.auth);
  vi.mocked(runtime.views.inUse).mockResolvedValue(true);
  await runtime.deleteAccount("codex", removed === "source" ? a.account.id : b.account.id);
  expect(await runtime.switchAccount(b.account.id, a.account.id)).toBe(false);
  expect(JSON.parse(await readFile(official(), "utf8"))).toEqual(a.auth);
  expect(ports.command).not.toHaveBeenCalled();
});

it("keeps the account usable when either half of local deletion fails", async () => {
  const {runtime, a, b, context} = await setup();
  vi.spyOn(context.secrets, "delete").mockRejectedValueOnce(new Error("fixture secret failure"));
  await expect(runtime.deleteAccount("codex", b.account.id)).rejects.toThrow();
  expect((await runtime.store.state()).accounts).toEqual([a.account, b.account]);
  vi.spyOn(runtime.store, "update").mockRejectedValueOnce(new Error("fixture index failure"));
  await expect(runtime.deleteAccount("codex", b.account.id)).rejects.toThrow();
  expect((await runtime.store.state()).accounts).toEqual([a.account, b.account]);
  expect(await runtime.store.auth(b.account.id)).toEqual(b.auth);
});

it("keeps manual refresh running if another account is deleted during the batch", async () => {
  const {runtime, a, b} = await setup();
  vi.mocked(Provider.prototype.quota).mockImplementationOnce(async () => {
    await runtime.deleteAccount("codex", b.account.id);
    return {quota: {weekly: 80, checkedAt: Date.now()}};
  });
  await runtime.refreshAll();
  expect((await runtime.store.state()).accounts.map(item => item.id)).toEqual([a.account.id]);
  expect(vi.mocked(Provider.prototype.listResetCredits).mock.calls.map(([auth]) => auth)).toEqual([a.auth]);
});

it("recovers an inactive quarantined account from the external owner's new generation before querying", async () => {
  const { runtime, a, b } = await setup(); await saveOfficial(b.auth);
  const latest = makeAuth("a", 2);
  const { authVersion } = await import("../src/credentials");
  await runtime.store.update(state => ({ ...state, accounts: state.accounts.map(account => account.id === a.account.id
    ? { ...account, authRefreshFailure: { version: authVersion(a.auth), message: "旧刷新令牌被使用" } } : account) }));
  ports.owned.mockImplementation(async (account: { id: string }) => account.id === a.account.id ? { auth: latest, renewalManaged: true } : undefined);
  await runtime.refreshAll();
  // 当前账号优先，备用账号仍必须使用其所有者的新代际凭据。
  expect(vi.mocked(Provider.prototype.quota).mock.calls.map(([auth]) => auth)).toEqual([b.auth, latest]);
  expect((await runtime.store.state()).accounts[0]?.authRefreshFailure).toBeUndefined();
  expect((await runtime.store.state()).accounts[0]?.error).toBeUndefined();
  expect(ports.native).not.toHaveBeenCalled(); expect(ports.fetch).not.toHaveBeenCalled();
  expect(JSON.parse(await readFile(official(), "utf8"))).toEqual(b.auth);
});

it("switching uses the target owner's fresh credentials rather than a stale imported snapshot", async () => {
  const { runtime, a, b } = await setup(); await saveOfficial(a.auth);
  const latest = makeAuth("b", 2);
  ports.owned.mockImplementation(async (account: { id: string }) => account.id === b.account.id ? { auth: latest, renewalManaged: true } : undefined);
  expect(await runtime.switchAccount(b.account.id)).toBe(true);
  expect(JSON.parse(await readFile(official(), "utf8"))).toEqual(latest);
  expect(ports.native).not.toHaveBeenCalled(); expect(ports.fetch).not.toHaveBeenCalled();
});

it("switching rereads the owner's target generation after delegated workers reach the auth barrier", async () => {
  const { runtime, a, b, context } = await setup(); await saveOfficial(a.auth);
  let target = makeAuth("b", 1);
  ports.owned.mockImplementation(async (account: { id: string }) => account.id === b.account.id ? { auth: target, renewalManaged: true } : undefined);
  const guarded = new Runtime(context, {
    prepareCodexAuthSwitch: vi.fn().mockImplementation(async () => { target = makeAuth("b", 2); return { id: "fixture-barrier", home }; }),
    finishCodexAuthSwitch: vi.fn().mockResolvedValue(undefined),
  });
  runtimes.push(guarded); vi.spyOn(guarded.views, "inUse").mockResolvedValue(false);
  expect(await guarded.switchAccount(b.account.id)).toBe(true);
  expect(JSON.parse(await readFile(official(), "utf8"))).toEqual(target);
  expect((await runtime.store.auth(b.account.id)).tokens.refresh_token).toBe("fixture-b-r2");
});

it("quota and reset reads use official rotated credentials and retain them for later switches", async () => {
  const { runtime, a } = await setup(); await saveOfficial(makeAuth("a", 1));
  await runtime.refreshAll();
  expect(vi.mocked(Provider.prototype.quota).mock.calls[0]?.[0].tokens.refresh_token).toBe("fixture-a-r1");
  expect(vi.mocked(Provider.prototype.listResetCredits).mock.calls[0]?.[0].tokens.refresh_token).toBe("fixture-a-r1");
  expect((await runtime.store.auth(a.account.id)).tokens.refresh_token).toBe("fixture-a-r1");
});

it("switch A to B to A saves the latest official generation before leaving A", async () => {
  const { runtime, a, b } = await setup(); await saveOfficial(makeAuth("a", 1));
  expect(await runtime.switchAccount(b.account.id)).toBe(true);
  expect(await runtime.switchAccount(a.account.id)).toBe(true);
  expect(JSON.parse(await readFile(official(), "utf8")).tokens.refresh_token).toBe("fixture-a-r1");
});

it("switching rejects credentials stored under the wrong account without touching official auth", async () => {
  const { runtime, a, b } = await setup(); await saveOfficial(a.auth);
  await runtime.store.saveAuth(b.account.id, a.auth);
  await expect(runtime.switchAccount(b.account.id)).rejects.toThrow(/身份|匹配/);
  expect(JSON.parse(await readFile(official(), "utf8"))).toEqual(a.auth);
});

it("outgoing credentials are captured after delegated Codex workers finish their auth barrier", async () => {
  const { runtime, a, b, context } = await setup(); await saveOfficial(makeAuth("a", 1));
  const prepare = vi.fn().mockResolvedValue("fixture-barrier");
  prepare.mockImplementationOnce(async () => { await saveOfficial(makeAuth("a", 2)); return "fixture-barrier"; });
  const guarded = new Runtime(context, { prepareCodexAuthSwitch: prepare, finishCodexAuthSwitch: vi.fn().mockResolvedValue(undefined) });
  runtimes.push(guarded); vi.spyOn(guarded.views, "inUse").mockResolvedValue(false);
  await guarded.switchAccount(b.account.id); await runtime.switchAccount(a.account.id);
  expect(JSON.parse(await readFile(official(), "utf8")).tokens.refresh_token).toBe("fixture-a-r2");
});

it("importing newer credentials repairs the currently active account without replacing it with a stale copy", async () => {
  const { runtime, a } = await setup(); await saveOfficial(a.auth);
  const incoming = join(root, "incoming.json"); await writeFile(incoming, JSON.stringify(makeAuth("a", 1)));
  expect(await runtime.importFiles([incoming])).toBe(1);
  expect(JSON.parse(await readFile(official(), "utf8")).tokens.refresh_token).toBe("fixture-a-r1");
});

it("an expired active account renews through the existing official process, with zero helper OAuth posts", async () => {
  const { runtime, a } = await setup(); const expired = makeAuth("a", 1, 1);
  await saveOfficial(expired); await runtime.store.saveAuth(a.account.id, expired);
  vi.mocked(Provider.prototype.quota).mockRestore();
  await runtime.refreshAll();
  expect(ports.native).toHaveBeenCalledTimes(1);
  expect(ports.fetch.mock.calls.every(([url]) => !String(url).includes("oauth/token"))).toBe(true);
  expect((await runtime.store.auth(a.account.id)).tokens.refresh_token).toBe("fixture-a-r2");
  expect((await runtime.store.state()).accounts[0]?.error).toBeUndefined();
});

it("two windows check every minute but renew a due active generation only once ahead of native expiry", async () => {
  const { runtime, a, context } = await setup();
  const due = makeAuth("a", 1, Math.floor(Date.now() / 1000) + 600);
  await saveOfficial(due); await runtime.store.saveAuth(a.account.id, due);
  const other = new Runtime(context); runtimes.push(other); vi.spyOn(other.views, "inUse").mockResolvedValue(true);
  vi.mocked(runtime.views.inUse).mockResolvedValue(true);
  for (const instance of [runtime, other]) Object.assign(instance, { initializing: false, lastAll: Date.now(), lastCurrent: Date.now() });
  const tick = (instance: Runtime) => (instance as unknown as { tick(): Promise<void> }).tick();
  await Promise.all([tick(runtime), tick(other)]);
  expect(ports.native).toHaveBeenCalledTimes(1);
  vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(Date.now() + 61000);
  await Promise.all([tick(runtime), tick(other)]);
  expect(ports.native).toHaveBeenCalledTimes(1);
  expect(ports.fetch).not.toHaveBeenCalled();
});

it("a healthy active credential is synchronized by the periodic check without rotating it", async () => {
  const { runtime, a } = await setup(); await saveOfficial(makeAuth("a", 1));
  vi.mocked(runtime.views.inUse).mockResolvedValue(true);
  Object.assign(runtime, { initializing: false, lastAll: Date.now(), lastCurrent: Date.now() });
  await (runtime as unknown as { tick(): Promise<void> }).tick();
  expect(ports.native).not.toHaveBeenCalled(); expect(ports.fetch).not.toHaveBeenCalled();
  expect((await runtime.store.auth(a.account.id)).tokens.refresh_token).toBe("fixture-a-r1");
});

it("exports one official-format file per account, including disabled accounts, with the latest local credentials", async () => {
  const { runtime, a, b } = await setup();
  const latestA = makeAuth("a", 2), latestB = makeAuth("b", 3);
  await saveOfficial(latestA);
  // Identical display names must still produce two independent files.
  await runtime.store.update(state => ({ ...state, accounts: state.accounts.map(account => account.id === b.account.id ? { ...account, email: a.account.email, enabled: false } : account) }));
  ports.owned.mockImplementation(async (account: { id: string }) => account.id === b.account.id ? { auth: latestB, renewalManaged: true } : undefined);
  expect(await runtime.exportAccounts()).toBe(2);
  const directories = (await readdir(root)).filter(name => name.startsWith("codex-auth-"));
  expect(directories).toHaveLength(1);
  const output = join(root, directories[0]!);
  const files = await readdir(output);
  expect(files).toHaveLength(2);
  expect(new Set(files).size).toBe(2);
  const actual: AuthFile[] = [];
  for (const name of files.sort()) {
    expect(name).toMatch(/\.auth\.json$/);
    const data: unknown = JSON.parse(await readFile(join(output, name), "utf8"));
    actual.push(parseAuth(data).auth);
    expect(data).toEqual(parseAuth(data).auth);
  }
  expect(actual).toEqual([latestA, latestB]);
  expect(JSON.parse(await readFile(official(), "utf8"))).toEqual(latestA);
  expect(await runtime.store.auth(a.account.id)).toEqual(latestA);
  expect(await runtime.store.auth(b.account.id)).toEqual(latestB);
  expect(ports.native).not.toHaveBeenCalled();
  expect(ports.fetch).not.toHaveBeenCalled();
  expect(runtime.message).toContain("成功 2/2");
  expect(runtime.message).toContain(output);
  expect(runtime.message).not.toContain(latestA.tokens.refresh_token!);
});

it("cancelling export leaves credentials unread and writes no export directory", async () => {
  const { runtime } = await setup();
  ports.exportDialog.mockResolvedValue(undefined);
  const load = vi.spyOn(runtime.store, "auth");
  expect(await runtime.exportAccounts()).toBe(0);
  expect(load).not.toHaveBeenCalled();
  expect((await readdir(root)).filter(name => name.startsWith("codex-auth-"))).toEqual([]);
});

it("reports failed accounts without exposing error contents and exports the remaining files", async () => {
  const { runtime, b } = await setup();
  const readAuth = runtime.store.auth.bind(runtime.store);
  vi.spyOn(runtime.store, "auth").mockImplementation(async id => {
    if (id === b.account.id) { throw new Error("fixture-secret-must-not-leak"); }
    return readAuth(id);
  });
  expect(await runtime.exportAccounts()).toBe(1);
  const directory = (await readdir(root)).find(name => name.startsWith("codex-auth-"))!;
  expect(await readdir(join(root, directory))).toHaveLength(1);
  expect(runtime.message).toContain("失败 1 个");
  expect(runtime.message).toContain(b.account.email);
  expect(runtime.message).not.toContain("fixture-secret-must-not-leak");
});

it("exports fresh batches on retry while keeping existing files intact and sanitizes filenames", async () => {
  const { runtime } = await setup();
  await runtime.store.update(state => ({ ...state, accounts: state.accounts.map(account => ({ ...account, email: "../CON\\forbidden:*?" })) }));
  expect(await runtime.exportAccounts()).toBe(2);
  const oldDirectory = (await readdir(root)).find(name => name.startsWith("codex-auth-"))!;
  const oldNames = await readdir(join(root, oldDirectory));
  const oldContents = await Promise.all(oldNames.map(name => readFile(join(root, oldDirectory, name), "utf8")));
  expect(await runtime.exportAccounts()).toBe(2);
  const directories = (await readdir(root)).filter(name => name.startsWith("codex-auth-"));
  expect(directories).toHaveLength(2);
  expect(await Promise.all(oldNames.map(name => readFile(join(root, oldDirectory, name), "utf8")))).toEqual(oldContents);
  expect(oldNames.every(name => !/[\\/:*?"<>|]/.test(name))).toBe(true);
});

it("does not label an account without a refresh token as an official portable login", async () => {
  const { runtime, a, b } = await setup();
  const incomplete = { ...b.auth, tokens: { ...b.auth.tokens } };
  delete incomplete.tokens.refresh_token;
  await runtime.store.saveAuth(b.account.id, incomplete);
  expect(await runtime.exportAccounts()).toBe(1);
  const directory = (await readdir(root)).find(name => name.startsWith("codex-auth-"))!;
  const files = await readdir(join(root, directory));
  expect(files).toHaveLength(1);
  expect(parseAuth(JSON.parse(await readFile(join(root, directory, files[0]!), "utf8"))).account.id).toBe(a.account.id);
  expect(runtime.message).toContain(b.account.email);
});

it("prevents duplicate folder dialogs while an export is pending and allows a later retry", async () => {
  const { runtime } = await setup();
  let finish!: (value: undefined) => void;
  ports.exportDialog.mockReturnValue(new Promise<undefined>(resolve => { finish = resolve; }));
  const exporting = runtime.exportAccounts();
  await vi.waitFor(() => expect(ports.exportDialog).toHaveBeenCalledOnce());
  expect(await runtime.exportAccounts()).toBe(0);
  expect(ports.exportDialog).toHaveBeenCalledOnce();
  finish(undefined);
  expect(await exporting).toBe(0);
  ports.exportDialog.mockResolvedValue([{ fsPath: root }]);
  expect(await runtime.exportAccounts()).toBe(2);
});

it("an empty account library reports that there is nothing to export", async () => {
  const { runtime } = await setup();
  await runtime.store.update(state => ({ ...state, accounts: [] }));
  expect(await runtime.exportAccounts()).toBe(0);
  expect(ports.exportDialog).not.toHaveBeenCalled();
});

it('Antigravity account reload preserves Codex window snapshots even in an Antigravity-only window', async () => {
 const {runtime}=await setup();
 const capture=vi.spyOn(runtime.views,'capture').mockResolvedValue([]);
 const prepare=vi.spyOn(runtime.recovery,'prepareReload').mockResolvedValue(undefined);
 const native=(runtime.antigravity as unknown as {native:{reload():Promise<void>}}).native;
 await native.reload();
 expect(capture).toHaveBeenCalledWith(true,true);
 expect(prepare).toHaveBeenCalledWith([]);
 expect(ports.command).toHaveBeenCalledWith('workbench.action.reloadWindow');
});
