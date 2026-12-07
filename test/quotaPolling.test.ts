import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as vscode from "vscode";
import { parseAuth } from "../src/accounts";
import { Provider } from "../src/provider";
import { ContextHandoffRuntime } from "../src/contextHandoffRuntime";
import type { ViewSnapshot } from "../src/models";
vi.mock("../src/cockpitCredentials", () => ({ CockpitCredentials: class { load = () => Promise.resolve(undefined); } }));

const ports = vi.hoisted(() => ({ inUse: true, currentRefreshSeconds: 60, snapshot: vi.fn(), command: vi.fn() }));
vi.mock("vscode", () => ({
  EventEmitter: class { event = () => ({ dispose() {} }); fire() {} dispose() {} },
  commands: { executeCommand: ports.command },
  window: { tabGroups: { all: [] } },
  workspace: {
    workspaceFolders: [],
    getConfiguration: () => ({ get: (key: string, fallback: unknown) => key === "currentRefreshSeconds" ? ports.currentRefreshSeconds : fallback }),
    onDidChangeConfiguration: () => ({ dispose() {} }),
  },
}));
vi.mock("../src/bridge", () => ({
  bridgeViews: ports.snapshot,
  codexInUse: async () => ports.inUse,
  refreshOfficialAuth: vi.fn(),
}));
import { Runtime } from "../src/runtime";

let root = "", home = "";
const runtimes: Runtime[] = [];
const savedViews: ViewSnapshot = {
  pending: false,
  items: [{ surface: "editor", id: "11111111-1111-1111-1111-111111111111", column: 2, active: true }],
};

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  vi.setSystemTime(new Date("2026-11-06T01:00:00Z"));
  vi.clearAllMocks(); ports.inUse = true; ports.currentRefreshSeconds = 60;
  ports.snapshot.mockResolvedValue([{ surface: "editor", column: 2, active: true }]);
  root = await mkdtemp(join(tmpdir(), "helper-quota-polling-")); home = join(root, "official");
  await mkdir(home); vi.stubEnv("CODEX_HOME", home);
  vi.spyOn(Provider.prototype, "quota").mockImplementation(async () => ({ quota: { hourly: 42, weekly: 91, checkedAt: Date.now() } }));
  vi.spyOn(Provider.prototype, "listResetCredits").mockImplementation(async () => ({ availableCount: 0, credits: [], checkedAt: Date.now() }));
});

afterEach(async () => {
  for (const runtime of runtimes.splice(0)) {
    runtime.dispose();
    const pending = runtime as unknown as { maintenanceWork?: Promise<void>; handoffCheck?: Promise<void> };
    await Promise.all([pending.maintenanceWork, pending.handoffCheck]);
  }
  vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

async function setup(allDue = false, beforeStart?: (runtime: Runtime) => void) {
  const secrets = new Map<string, string>();
  const runtime = new Runtime({
    globalStorageUri: { fsPath: join(root, "store") }, logUri: { fsPath: join(root, "window", "exthost", "helper") },
    workspaceState: { update: async () => {} }, subscriptions: [],
    secrets: { get: async (key: string) => secrets.get(key), store: async (key: string, value: string) => { secrets.set(key, value); } },
  } as unknown as vscode.ExtensionContext);
  runtimes.push(runtime);
  const make = (name: string) => parseAuth({ tokens: {
    id_token: `e30.${Buffer.from(JSON.stringify({ email: `${name}@example.invalid` })).toString("base64url")}.fixture`,
    access_token: "fixture-access", account_id: `fixture-${name}`,
  } });
  const a = make("a"), b = make("b");
  await writeFile(join(home, "auth.json"), JSON.stringify(a.auth));
  for (const value of [a, b]) await runtime.store.saveAuth(value.account.id, value.auth);
  await runtime.store.update(state => ({ ...state, accounts: [a.account, b.account] }));
  vi.spyOn(runtime.store, "views").mockResolvedValue(savedViews);
  const saveViews = vi.spyOn(runtime.store, "saveViews").mockResolvedValue();
  const recoveryCapture = vi.spyOn(runtime.recovery, "capture").mockResolvedValue(undefined);
  vi.spyOn(runtime, "restoreTasks").mockResolvedValue();
  const switchAccount = vi.spyOn(runtime, "switchAccount").mockResolvedValue(false);
  beforeStart?.(runtime);
  await runtime.start();
  Object.assign(runtime, { lastAll: allDue ? 0 : Date.now(), lastCurrent: 0 });
  const tick = async () => {
    try { await (runtime as unknown as { tick(): Promise<void> }).tick(); }
    catch (error) { runtime.notice(error instanceof Error ? error.message : "检查失败"); }
  };
  return { runtime, a, b, saveViews, recoveryCapture, switchAccount, tick };
}

it.each([false, true])("switches the login on disk once from the timer when the initial window check fails=%s", async failsAtStartup => {
  ports.snapshot.mockResolvedValue([{surface: "sidebar", column: 1, active: true, path: "/"}]);
  vi.spyOn(ContextHandoffRuntime.prototype, "tick").mockResolvedValue();
  vi.mocked(Provider.prototype.quota).mockImplementation(async auth => ({
    quota: {hourly: auth.tokens.account_id === "fixture-a" ? 5 : 90, weekly: 90, checkedAt: Date.now()},
  }));
  const {runtime, a, b} = await setup(true, instance => {
    vi.mocked(instance.store.views).mockRestore();
    vi.mocked(instance.store.saveViews).mockRestore();
    vi.mocked(instance.restoreTasks).mockRestore();
    vi.mocked(instance.switchAccount).mockRestore();
    if (failsAtStartup) {vi.spyOn(instance.views, "inUse").mockRejectedValueOnce(new Error("fixture window loading"));}
  });
  if (!failsAtStartup) {await vi.waitFor(() => expect(runtime.message).toBe("准备就绪。"));}
  expect(await runtime.activeId()).toBe(a.account.id);
  await vi.advanceTimersByTimeAsync(3000);
  await vi.waitFor(() => expect(ports.command.mock.calls.filter(([cmd]) => cmd === "workbench.action.reloadWindow")).toHaveLength(1));
  expect(await runtime.activeId()).toBe(b.account.id);
  const switched = await runtime.store.state();
  expect(switched.activeId).toBe(b.account.id);
  expect(switched.generation).toBeTruthy();
  await vi.advanceTimersByTimeAsync(9000);
  expect((await runtime.store.state()).generation).toBe(switched.generation);
  expect(ports.command.mock.calls.filter(([cmd]) => cmd === "workbench.action.reloadWindow")).toHaveLength(1);
});

it("the actual timer refreshes current quota on schedule while a Codex page has no route", async () => {
  const { runtime, a, saveViews, recoveryCapture, switchAccount, tick } = await setup();
  const startedAt = Date.now();
  await vi.advanceTimersByTimeAsync(3000);
  await vi.waitFor(async () => expect((await runtime.store.state()).accounts[0]?.quota?.checkedAt).toBeGreaterThan(startedAt));
  expect(Provider.prototype.quota).toHaveBeenCalledTimes(1);
  expect(vi.mocked(Provider.prototype.quota).mock.calls[0]?.[0]).toEqual(a.auth);
  await vi.waitFor(() => expect(runtime.message).toMatch(/页面仍在加载/));
  expect(saveViews).not.toHaveBeenCalled(); expect(recoveryCapture).toHaveBeenCalledTimes(1);
  expect(switchAccount).not.toHaveBeenCalled();
  expect(JSON.parse(await readFile(join(home, "auth.json"), "utf8"))).toEqual(a.auth);
  expect(await runtime.store.views("fixture")).toEqual(savedViews);
  const firstCheck = (await runtime.store.state()).accounts[0]!.quota!.checkedAt;
  await vi.waitFor(() => expect((runtime as unknown as { ticking: boolean }).ticking).toBe(false));
  vi.mocked(Provider.prototype.quota).mockClear();
  // 文件读取仍使用真实 IO；固定日期边界并串行完成检查，避免一次跳过几十次异步定时事件。
  vi.setSystemTime(firstCheck + 59000);
  await tick();
  expect(Provider.prototype.quota).not.toHaveBeenCalled();
  vi.setSystemTime(firstCheck + 61000);
  await vi.advanceTimersByTimeAsync(3000);
  await vi.waitFor(() => expect(Provider.prototype.quota).toHaveBeenCalledTimes(1));
  await vi.waitFor(async () => expect((await runtime.store.state()).accounts[0]?.quota?.checkedAt).toBeGreaterThan(firstCheck));
  await vi.waitFor(() => expect((runtime as unknown as { ticking: boolean }).ticking).toBe(false));
});

it("the all-account interval refreshes every enabled account despite an unresolved page", async () => {
  const { runtime, a, b, saveViews, switchAccount, tick } = await setup(true);
  await tick();
  expect(vi.mocked(Provider.prototype.quota).mock.calls.map(([auth]) => auth.tokens.account_id)).toEqual([a.auth.tokens.account_id, b.auth.tokens.account_id]);
  expect((await runtime.store.state()).accounts.every(account => account.quota?.checkedAt === Date.now())).toBe(true);
  expect(runtime.message).toMatch(/页面仍在加载/);
  expect(saveViews).not.toHaveBeenCalled(); expect(switchAccount).not.toHaveBeenCalled();
});

it("an unavailable snapshot bridge does not block quota or permit an unsafe account switch", async () => {
  const { runtime, a, b, saveViews, switchAccount, tick } = await setup();
  await runtime.store.update(state => ({ ...state, accounts: state.accounts.map(account => account.id === b.account.id
    ? { ...account, quota: { hourly: 90, weekly: 90, checkedAt: Date.now() } } : account) }));
  ports.snapshot.mockRejectedValue(new Error("官方 Codex 页面适配协议不匹配"));
  vi.mocked(Provider.prototype.quota).mockResolvedValue({ quota: { hourly: 0, weekly: 0, checkedAt: Date.now() } });
  await tick();
  expect((await runtime.store.state()).accounts[0]?.quota?.hourly).toBe(0);
  expect(runtime.message).toMatch(/协议不匹配/);
  expect(saveViews).not.toHaveBeenCalled(); expect(switchAccount).not.toHaveBeenCalled();
  ports.snapshot.mockResolvedValue([{ surface: "editor", column: 2, active: true, path: `/local/${savedViews.items[0]!.id}` }]);
  await tick();
  expect(switchAccount).toHaveBeenCalledExactlyOnceWith(b.account.id, a.account.id);
});

it("two unloaded editors with confirmed identities preserve pending views and allow normal automatic switching", async () => {
  const { runtime, a, b, saveViews, switchAccount, tick } = await setup();
  const pending: ViewSnapshot = { pending: true, items: [
    savedViews.items[0]!,
    { surface: "editor", column: 1, active: false, id: "aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb" },
    { surface: "editor", column: 1, active: false, id: "cccccccc-1111-2222-3333-dddddddddddd" },
  ] };
  vi.mocked(runtime.store.views).mockResolvedValue(pending);
  ports.snapshot.mockResolvedValue(pending.items.map(item => ({ ...item, path: `/local/${item.id}`, composerReady: item.active })));
  await runtime.store.update(state => ({ ...state, accounts: state.accounts.map(account => account.id === b.account.id
    ? { ...account, quota: { hourly: 90, weekly: 90, checkedAt: Date.now() } } : account) }));
  vi.mocked(Provider.prototype.quota).mockResolvedValue({ quota: { hourly: 0, weekly: 90, checkedAt: Date.now() } });
  await tick();
  expect(switchAccount).toHaveBeenCalledExactlyOnceWith(b.account.id, a.account.id);
  // 普通切号的准备阶段仍保留三个原对话，不需要强制捕获。
  await runtime.views.capture(true);
  expect(saveViews).toHaveBeenLastCalledWith(expect.any(String), pending);
});

it("task-state capture failure cannot block the preceding quota read or erase its error", async () => {
  const { runtime, recoveryCapture, switchAccount, tick } = await setup();
  ports.snapshot.mockResolvedValue([{ surface: "editor", column: 2, active: true, path: `/local/${savedViews.items[0]!.id}` }]);
  recoveryCapture.mockRejectedValue(new Error("无法保存原任务状态"));
  await tick();
  expect((await runtime.store.state()).accounts[0]?.quota?.hourly).toBe(42);
  expect(runtime.message).toBe("无法保存原任务状态");
  expect(switchAccount).not.toHaveBeenCalled();
});

it("an unfinished handoff does not block due quota polling or start duplicate maintenance", async () => {
  let finish = () => {};
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const handoff = vi.spyOn(ContextHandoffRuntime.prototype, "tick").mockReturnValue(pending);
  const { runtime, tick } = await setup();
  ports.snapshot.mockResolvedValue([{ surface: "editor", column: 2, active: true, path: `/local/${savedViews.items[0]!.id}` }]);
  let first: Promise<void> | undefined, second: Promise<void> | undefined;
  try {
    first = tick();
    await vi.waitFor(() => expect(Provider.prototype.quota).toHaveBeenCalledTimes(1));
    await first;
    await vi.waitFor(() => expect(handoff).toHaveBeenCalledTimes(1));
    vi.setSystemTime(Date.now() + 61000);
    second = tick();
    await vi.waitFor(() => expect(Provider.prototype.quota).toHaveBeenCalledTimes(2));
    await second;
    expect(handoff).toHaveBeenCalledTimes(1);
  } finally {
    finish(); await first; await second;
    await (runtime as unknown as { maintenanceWork?: Promise<void> }).maintenanceWork;
  }
});

it("automatic candidate refresh switches without waiting for reset-card reads", async () => {
  let finish = () => {};
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const cards = vi.mocked(Provider.prototype.listResetCredits).mockImplementation(async () => {
    await pending; return { availableCount: 0, credits: [], checkedAt: Date.now() };
  });
  const { runtime, a, b, switchAccount, tick } = await setup();
  ports.snapshot.mockResolvedValue([{ surface: "editor", column: 2, active: true, path: `/local/${savedViews.items[0]!.id}` }]);
  await runtime.store.update(state => ({ ...state, accounts: state.accounts.map(account => ({ ...account,
    quota: { hourly: account.id === a.account.id ? 0 : 90, weekly: 90, checkedAt: Date.now() } })) }));
  vi.mocked(Provider.prototype.quota).mockImplementation(async auth => ({ quota: { hourly: auth.tokens.account_id === a.auth.tokens.account_id ? 0 : 90, weekly: 90, checkedAt: Date.now() } }));
  Object.assign(runtime, { lastAll: Date.now() - 31000, lastCurrent: Date.now() });
  let work: Promise<void> | undefined;
  try {
    work = tick();
    await vi.waitFor(() => expect(switchAccount).toHaveBeenCalledExactlyOnceWith(b.account.id, a.account.id));
    await work;
    // 周期卡片查询保留在维护中，切号不需要等待卡片接口返回。
    await vi.waitFor(() => expect(cards).toHaveBeenCalled());
  } finally {
    finish(); await work;
    await (runtime as unknown as { maintenanceWork?: Promise<void> }).maintenanceWork;
  }
});

it("records the current account check time before slow later accounts and keeps manual card refresh", async () => {
  const { runtime, a, b } = await setup();
  const currentCheckedAt = Date.now();
  await runtime.store.update(state => ({ ...state, accounts: [...state.accounts].reverse() }));
  vi.mocked(Provider.prototype.quota).mockImplementation(async auth => {
    if (auth.tokens.account_id === b.auth.tokens.account_id) vi.setSystemTime(Date.now() + 90000);
    return { quota: { hourly: 50, weekly: 90, checkedAt: Date.now() } };
  });
  await runtime.refreshAll();
  expect(vi.mocked(Provider.prototype.quota).mock.calls.map(([auth]) => auth.tokens.account_id)).toEqual([a.auth.tokens.account_id, b.auth.tokens.account_id]);
  expect((runtime as unknown as { lastCurrent: number }).lastCurrent).toBe(currentCheckedAt);
  expect(Provider.prototype.listResetCredits).toHaveBeenCalledTimes(2);
});

it.each(["switching", "disposed"])("does not begin a handoff when the next check runs while %s", async state => {
  const handoff = vi.spyOn(ContextHandoffRuntime.prototype, "tick").mockResolvedValue();
  const { runtime, tick } = await setup();
  ports.snapshot.mockResolvedValue([{ surface: "editor", column: 2, active: true, path: "/local/" + savedViews.items[0]!.id }]);
  if (state === "disposed") runtime.dispose();
  else Object.assign(runtime, { switching: true });
  await tick();
  expect(handoff).not.toHaveBeenCalled();
});

it("checks handoff even when account capture throws", async () => {
  const handoff = vi.spyOn(ContextHandoffRuntime.prototype, "tick").mockResolvedValue();
  const { runtime, recoveryCapture, tick } = await setup();
  recoveryCapture.mockRejectedValue(new Error("capture failed"));
  await tick();
  expect(runtime.message).toBe("capture failed");
  expect(handoff).toHaveBeenCalledTimes(1);
});

it("checks handoff while quota polling is still waiting", async () => {
  const handoff = vi.spyOn(ContextHandoffRuntime.prototype, "tick").mockResolvedValue();
  const { tick } = await setup();
  let finish = () => {};
  const pending = new Promise<void>(resolve => { finish = resolve; });
  vi.mocked(Provider.prototype.quota).mockImplementation(async () => {
    await pending;
    return { quota: { hourly: 42, weekly: 91, checkedAt: Date.now() } };
  });
  const monitor = tick();
  try {
    await vi.waitFor(() => expect(Provider.prototype.quota).toHaveBeenCalled());
    expect(handoff).toHaveBeenCalledTimes(1);
  } finally {
    finish();
    await monitor;
  }
});

it("uses the configured five-minute interval even if every snapshot remains unresolved", async () => {
  ports.currentRefreshSeconds = 300;
  const { tick } = await setup();
  await tick(); expect(Provider.prototype.quota).toHaveBeenCalledTimes(1);
  vi.mocked(Provider.prototype.quota).mockClear();
  vi.setSystemTime(Date.now() + 299000); await tick();
  expect(Provider.prototype.quota).not.toHaveBeenCalled();
  vi.setSystemTime(Date.now() + 2000); await tick();
  expect(Provider.prototype.quota).toHaveBeenCalledTimes(1);
});

it("windows without Codex keep skipping automatic quota, snapshots and reloads", async () => {
  const { saveViews, switchAccount, tick } = await setup(true); ports.inUse = false;
  await tick();
  expect(Provider.prototype.quota).not.toHaveBeenCalled();
  expect(ports.snapshot).not.toHaveBeenCalled(); expect(saveViews).not.toHaveBeenCalled();
  expect(switchAccount).not.toHaveBeenCalled(); expect(ports.command).not.toHaveBeenCalled();
});
