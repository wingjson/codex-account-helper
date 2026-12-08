import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as vscode from "vscode";
import type { SessionState } from "../src/models";
import { parseAuth } from "../src/accounts";
import { Provider } from "../src/provider";

const ports = vi.hoisted(() => ({ home: "", inUse: true, autoResume: true, state: vi.fn(), snapshot: vi.fn(), command: vi.fn() }));
vi.mock("vscode", () => ({
  EventEmitter: class { event = () => ({ dispose() {} }); fire() {} dispose() {} },
  commands: { executeCommand: ports.command }, window: { tabGroups: { all: [] } },
  workspace: { workspaceFolders: [], onDidChangeConfiguration: () => ({ dispose() {} }),
    getConfiguration: () => ({ get: (key: string, fallback: unknown) => key === "currentRefreshSeconds" ? 300 : key === "autoResumeEnabled" ? ports.autoResume : fallback }) },
}));
vi.mock("../src/cockpitCredentials", () => ({ CockpitCredentials: class { load = () => Promise.resolve(undefined); } }));
vi.mock("../src/bridge", () => ({ bridgeViews: ports.snapshot, codexInUse: async () => ports.inUse, refreshOfficialAuth: vi.fn() }));
vi.mock("../src/sessions", () => ({
  codexHome: () => ports.home, discoverSessionIds: async () => ["11111111-1111-1111-1111-111111111111"],
  readSessionState: ports.state, continueSession: vi.fn(), sessionReady: vi.fn(), openSession: vi.fn(), recentSessions: vi.fn(),
}));
import { Runtime } from "../src/runtime";

let root = "";
const runtimes: Runtime[] = [];
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  vi.setSystemTime(new Date("2026-11-06T05:00:00Z")); vi.clearAllMocks();
  root = await mkdtemp(join(tmpdir(), "helper-quota-reaction-")); ports.home = join(root, "official"); await mkdir(ports.home);
  ports.inUse = true; ports.autoResume = true;
  ports.snapshot.mockResolvedValue([{ surface: "editor", column: 1, active: true, path: "/local/11111111-1111-1111-1111-111111111111" }]);
  ports.state.mockResolvedValue({ outcome: "interrupted", running: false, quotaLimited: true,
    quotaLimitedAt: Date.now() - 5000, lastEventAt: Date.now() - 1000, turnId: "quota-turn" } satisfies SessionState);
  vi.spyOn(Provider.prototype, "quota").mockImplementation(async () => ({ quota: { hourly: 42, weekly: 91, checkedAt: Date.now() } }));
  vi.spyOn(Provider.prototype, "listResetCredits").mockResolvedValue({ availableCount: 0, credits: [], checkedAt: Date.now() });
});
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) {
    runtime.dispose();
    await (runtime as unknown as { maintenanceWork?: Promise<void> }).maintenanceWork;
  }
  vi.restoreAllMocks(); vi.useRealTimers();
  if (root && !root.startsWith(join(tmpdir(), "helper-quota-reaction-"))) throw new Error("Unsafe test cleanup");
  if (root) await rm(root, { recursive: true, force: true });
});
async function setup() {
  const secrets = new Map<string, string>();
  const runtime = new Runtime({ globalStorageUri: { fsPath: join(root, "private") }, logUri: { fsPath: join(root, "window", "exthost", "helper") },
    workspaceState: { update: async () => {} }, subscriptions: [], secrets: { get: async (key: string) => secrets.get(key),
      store: async (key: string, value: string) => { secrets.set(key, value); } } } as unknown as vscode.ExtensionContext);
  runtimes.push(runtime);
  const make = (name: string) => parseAuth({ tokens: { id_token: `e30.${Buffer.from(JSON.stringify({ email: `${name}@example.invalid` })).toString("base64url")}.fixture`,
    access_token: "fixture-access", account_id: name } });
  const a = make("a"), b = make("b");
  for (const account of [a, b]) await runtime.store.saveAuth(account.account.id, account.auth);
  await writeFile(join(ports.home, "auth.json"), JSON.stringify(a.auth));
  await runtime.store.update(state => ({ ...state, generation: "generation-a", activeId: a.account.id, switchedAt: Date.now() - 30000,
    accounts: [a, b].map(account => ({ ...account.account, quota: { hourly: 60, weekly: 80, checkedAt: Date.now() - 20000 } })) }));
  vi.spyOn(runtime, "restoreTasks").mockResolvedValue();
  const switchAccount = vi.spyOn(runtime, "switchAccount").mockResolvedValue(false);
  await runtime.start();
  Object.assign(runtime, { lastAll: Date.now(), lastCurrent: Date.now(), lastAuthCheck: Date.now() });
  const tick = () => (runtime as unknown as { tick(): Promise<void> }).tick();
  return { runtime, a, b, switchAccount, tick };
}

it("remembers a native start only when that conversation is open in the same window", async () => {
  const {runtime} = await setup();
  const id = "11111111-1111-1111-1111-111111111111";
  await runtime.observeStartedTurn("22222222-2222-2222-2222-222222222222", "other-turn", Date.now());
  expect(await runtime.recovery.count()).toBe(0);
  await runtime.observeStartedTurn(id, "new-turn", Date.now());
  expect(await runtime.store.recovery(runtime.recovery.workspace)).toMatchObject([{id, turnId: "new-turn", phase: "pending"}]);
  expect(await runtime.store.views(runtime.recovery.workspace)).toMatchObject({pending: false, items: [{id, surface: "editor"}]});
  expect(Provider.prototype.quota).not.toHaveBeenCalled();
});

it("the timer immediately queries actual quota and switches after a fresh captured limit without waiting five minutes", async () => {
  const { runtime, a, b, switchAccount } = await setup();
  vi.mocked(Provider.prototype.quota).mockResolvedValue({ quota: { hourly: 0, weekly: 80, checkedAt: Date.now() } });
  await vi.advanceTimersByTimeAsync(3000);
  await vi.waitFor(() => expect(switchAccount).toHaveBeenCalledExactlyOnceWith(b.account.id, a.account.id));
  expect(vi.mocked(Provider.prototype.quota).mock.calls.map(([auth]) => auth.tokens.account_id)).toEqual([a.auth.tokens.account_id]);
  expect((await runtime.store.state()).accounts[0]?.quota?.hourly).toBe(0);
  expect(ports.command).not.toHaveBeenCalled();
});

it("one error triggers one actual read and never invents zero or repeatedly refreshes as other events arrive", async () => {
  const { runtime, switchAccount, tick } = await setup();
  await tick();
  expect(Provider.prototype.quota).toHaveBeenCalledTimes(1);
  expect((await runtime.store.state()).accounts[0]?.quota?.hourly).toBe(42);
  vi.setSystemTime(Date.now() + 10000);
  ports.state.mockResolvedValue({ outcome: "interrupted", quotaLimited: true, quotaLimitedAt: Date.now() - 15000, lastEventAt: Date.now(), turnId: "quota-turn" });
  await tick();
  expect(Provider.prototype.quota).toHaveBeenCalledTimes(1);
  expect(switchAccount).not.toHaveBeenCalled();
});

it("an old account error is ignored even if a later ordinary event is newer than the switch", async () => {
  const { runtime, switchAccount, tick } = await setup();
  await runtime.store.update(state => ({ ...state, switchedAt: Date.now() - 2000 }));
  await tick();
  expect(Provider.prototype.quota).not.toHaveBeenCalled(); expect(switchAccount).not.toHaveBeenCalled();
});

it("an already newer official quota observation satisfies the signal without another request", async () => {
  const { runtime, tick } = await setup();
  await runtime.store.update(state => ({ ...state, accounts: state.accounts.map(account => ({ ...account,
    quota: { hourly: 60, weekly: 80, checkedAt: Date.now() } })) }));
  await tick(); expect(Provider.prototype.quota).not.toHaveBeenCalled();
});

it("a switch during recovery capture cannot apply an old signal to the new current account", async () => {
  const { runtime, b, switchAccount, tick } = await setup();
  ports.state.mockImplementationOnce(async () => {
    await writeFile(join(ports.home, "auth.json"), JSON.stringify(b.auth));
    await runtime.store.update(state => ({ ...state, generation: "generation-b", activeId: b.account.id, switchedAt: Date.now() }));
    return { outcome: "interrupted", quotaLimited: true, quotaLimitedAt: Date.now() - 1000, turnId: "quota-turn" };
  });
  await tick(); expect(Provider.prototype.quota).not.toHaveBeenCalled(); expect(switchAccount).not.toHaveBeenCalled();
});

it("an account change during the official read prevents switching based on its late result", async () => {
  const { runtime, b, switchAccount, tick } = await setup();
  vi.mocked(Provider.prototype.quota).mockImplementationOnce(async () => {
    await writeFile(join(ports.home, "auth.json"), JSON.stringify(b.auth));
    await runtime.store.update(state => ({ ...state, generation: "generation-b", activeId: b.account.id, switchedAt: Date.now() }));
    return { quota: { hourly: 0, weekly: 80, checkedAt: Date.now() } };
  });
  await tick(); expect(Provider.prototype.quota).toHaveBeenCalledTimes(1); expect(switchAccount).not.toHaveBeenCalled();
});

it("query failure retains actual cached quota and cannot trigger a switch from the error signal alone", async () => {
  const { runtime, switchAccount, tick } = await setup();
  vi.mocked(Provider.prototype.quota).mockRejectedValue(new Error("fixture network unavailable"));
  await tick();
  expect(Provider.prototype.quota).toHaveBeenCalledTimes(1);
  expect((await runtime.store.state()).accounts[0]).toMatchObject({ quota: { hourly: 60 }, error: "fixture network unavailable" });
  expect(switchAccount).not.toHaveBeenCalled();
});

it("an unresolved second page blocks switching while an identified current session still updates actual quota", async () => {
  const { runtime, switchAccount, tick } = await setup();
  ports.snapshot.mockResolvedValue([
    { surface: "editor", column: 1, active: true, path: "/local/11111111-1111-1111-1111-111111111111" },
    { surface: "editor", column: 2, active: false },
  ]);
  await expect(tick()).rejects.toThrow(/页面仍在加载/);
  expect(Provider.prototype.quota).toHaveBeenCalledTimes(1);
  expect((await runtime.store.state()).accounts[0]?.quota?.hourly).toBe(42);
  expect(switchAccount).not.toHaveBeenCalled();
});

it("limit reaction still queries quota when automatic page restoration is disabled", async () => {
  ports.autoResume = false;
  const { runtime, tick } = await setup();
  const captureViews = vi.spyOn(runtime.views, "capture");
  await tick(); expect(Provider.prototype.quota).toHaveBeenCalledTimes(1);
  expect(captureViews).not.toHaveBeenCalled();
});

it("candidate refresh cannot switch away after the current account is confirmed healthy again", async () => {
  const { runtime, switchAccount, tick } = await setup();
  Object.assign(runtime, { lastAll: Date.now() - 60000 });
  vi.mocked(Provider.prototype.quota).mockResolvedValueOnce({ quota: { hourly: 0, weekly: 80, checkedAt: Date.now() } });
  await tick();
  expect((await runtime.store.state()).accounts[0]?.quota?.hourly).toBe(42);
  expect(switchAccount).not.toHaveBeenCalled();
});

it("a concurrent manual refresh cannot consume the new limit signal before any newer quota is available", async () => {
  const { runtime, tick } = await setup();
  Object.assign(runtime, { refreshing: true });
  await tick(); expect(Provider.prototype.quota).not.toHaveBeenCalled();
  Object.assign(runtime, { refreshing: false });
  vi.setSystemTime(Date.now() + 10000);
  await tick(); expect(Provider.prototype.quota).toHaveBeenCalledTimes(1);
});
