import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as vscode from "vscode";
import { parseAuth } from "../src/accounts";
vi.mock("../src/cockpitCredentials", () => ({ CockpitCredentials: class { load = () => Promise.resolve(undefined); } }));
const ports = vi.hoisted(() => ({ auto: vi.fn(), refresh: vi.fn(), manualUse: vi.fn(), confirm: vi.fn(), quota: vi.fn(), inUse: vi.fn(), rawUse: vi.fn() }));
vi.mock("vscode", () => ({
  EventEmitter: class {
    private readonly listeners = new Set<() => void>();
    event = (listener: () => void) => { this.listeners.add(listener); return { dispose: () => { this.listeners.delete(listener); } }; };
    fire() { for (const listener of this.listeners) listener(); }
    dispose() { this.listeners.clear(); }
  },
  workspace: { workspaceFolders: [], getConfiguration: () => ({ get: (key: string, fallback: unknown) => key === "autoResumeEnabled" || key === "autoSwitchEnabled" ? false : fallback }), onDidChangeConfiguration: () => ({ dispose() {} }) },
  window: { showWarningMessage: ports.confirm },
}));
vi.mock("../src/provider", () => ({ Provider: class { quota = ports.quota; consumeResetCredit = ports.rawUse; async close() {} } }));
vi.mock("../src/resetManager", () => ({ ResetManager: class { autoUseExpiring = ports.auto; refresh = ports.refresh; use = ports.manualUse; } }));
vi.mock("../src/views", () => ({ WindowViews: class { inUse = ports.inUse; async hasPendingRestore() { return false; } } }));
vi.mock("../src/recovery", () => ({ Recovery: class { async count() { return 0; } } }));
import { Runtime } from "../src/runtime";
import { Panel } from "../src/panel";
const roots: string[] = [], runtimes: Runtime[] = [], panels: Panel[] = [];
beforeEach(() => {
  vi.clearAllMocks();vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });vi.setSystemTime(new Date("2026-11-03T12:00:00Z"));
  ports.confirm.mockResolvedValue(undefined);ports.inUse.mockResolvedValue(false);ports.auto.mockResolvedValue({ checked: 0, used: 0, failed: 0 });
  ports.refresh.mockResolvedValue({ succeeded: 1, failed: 0 });ports.quota.mockResolvedValue({ quota: { weekly: 50, checkedAt: Date.now() } });
});
afterEach(async () => {
  for (const panel of panels.splice(0)) panel.dispose();for (const runtime of runtimes.splice(0)) runtime.dispose();vi.useRealTimers();vi.restoreAllMocks();vi.unstubAllEnvs();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function setup() {
  const directory = await mkdtemp(join(tmpdir(), "helper-auto-reset-runtime-"));roots.push(directory);const secrets = new Map<string, string>();
  vi.stubEnv("CODEX_HOME", join(directory, "official"));
  const context = { globalStorageUri: { fsPath: directory }, logUri: { fsPath: join(directory, "window", "exthost", "helper") }, subscriptions: [], workspaceState: { update: async () => {} }, secrets: { get: async (key: string) => secrets.get(key), store: async (key: string, value: string) => { secrets.set(key, value); } } } as unknown as vscode.ExtensionContext;
  const make = (email: string, account: string) => parseAuth({ tokens: { id_token: `e30.${Buffer.from(JSON.stringify({ email })).toString("base64url")}.fixture`, access_token: `fixture-${account}`, account_id: account } });
  const a = make("a@example.invalid", "account-a"), b = make("b@example.invalid", "account-b");
  const runtime = new Runtime(context);runtimes.push(runtime);vi.spyOn(runtime, "activeId").mockResolvedValue("");
  await runtime.store.saveAuth(a.account.id, a.auth);await runtime.store.saveAuth(b.account.id, b.auth);
  await runtime.store.update(state => ({ ...state, accounts: [a.account, b.account] }));await runtime.start();
  const tick = () => (runtime as unknown as { tick(): Promise<void> }).tick();
  return { runtime, context, a: a.account, b: b.account, tick };
}
describe("per-account automatic expiring-card permission", () => {
  it("keeps every account off by default and performs no automatic card check or use", async () => {
    const { runtime, tick } = await setup();await tick();vi.setSystemTime(Date.now() + 120000);await tick();
    expect((await runtime.store.state()).accounts.every(account => account.autoResetBeforeExpiry !== true)).toBe(true);
    expect(ports.auto).not.toHaveBeenCalled();expect(ports.rawUse).not.toHaveBeenCalled();expect(ports.confirm).not.toHaveBeenCalled();
  });
  it("requires native per-account confirmation and cancellation cannot enable the setting", async () => {
    const { runtime, a } = await setup();await runtime.setAutoReset(a.id, true);
    expect(ports.confirm).toHaveBeenCalledWith(expect.stringContaining(a.email), expect.objectContaining({ modal: true, detail: expect.stringMatching(/到期前.*1.*小时/) }), "允许自动使用");
    const detail = ports.confirm.mock.calls[0]![1].detail;expect(detail).toContain(a.accountId);expect(detail).toContain("无需逐次确认");expect(detail).toMatch(/最早/);expect(detail).toMatch(/不会购买|无需买卡/);
    expect((await runtime.store.state()).accounts.find(account => account.id === a.id)?.autoResetBeforeExpiry).not.toBe(true);
    expect(ports.auto).not.toHaveBeenCalled();expect(ports.rawUse).not.toHaveBeenCalled();
  });
  it("enables only the confirmed account, treats repeated enable as idempotent and disables immediately", async () => {
    const { runtime, a, b } = await setup();ports.confirm.mockResolvedValue("允许自动使用");await runtime.setAutoReset(b.id, true);await runtime.setAutoReset(b.id, true);
    expect(ports.confirm).toHaveBeenCalledTimes(1);let state = await runtime.store.state();expect(state.accounts.find(account => account.id === a.id)?.autoResetBeforeExpiry).not.toBe(true);expect(state.accounts.find(account => account.id === b.id)?.autoResetBeforeExpiry).toBe(true);
    ports.confirm.mockImplementation(() => new Promise(() => {}));await runtime.setAutoReset(b.id, false);
    state = await runtime.store.state();expect(state.accounts.find(account => account.id === b.id)?.autoResetBeforeExpiry).toBe(false);expect(ports.confirm).toHaveBeenCalledTimes(1);
    expect(ports.auto).not.toHaveBeenCalled();expect(ports.rawUse).not.toHaveBeenCalled();
  });
  it("does not let a pending enable dialog overwrite a later disable", async () => {
    const { runtime, a } = await setup();let resolve!: (value: string) => void;
    ports.confirm.mockImplementation(() => new Promise<string>(done => { resolve = done; }));
    const enabling = runtime.setAutoReset(a.id, true);await vi.waitFor(() => expect(ports.confirm).toHaveBeenCalledTimes(1));
    await runtime.setAutoReset(a.id, false);resolve("允许自动使用");await enabling;
    expect((await runtime.store.state()).accounts.find(account => account.id === a.id)?.autoResetBeforeExpiry).toBe(false);
  });
  it("does not let another window's delayed native confirmation undo an explicit disable", async () => {
    const { runtime, context, a } = await setup();const other = new Runtime(context);runtimes.push(other);
    let resolve!: (value: string) => void;ports.confirm.mockImplementation(() => new Promise<string>(done => { resolve = done; }));
    const enabling = runtime.setAutoReset(a.id, true);await vi.waitFor(() => expect(ports.confirm).toHaveBeenCalledTimes(1));
    await other.setAutoReset(a.id, false);const disabled = (await other.store.state()).accounts.find(account => account.id === a.id)!;
    expect(disabled.autoResetBeforeExpiry).toBe(false);
    const result = expect(enabling).rejects.toThrow(/授权.*变化|授权.*更新/);resolve("允许自动使用");await result;
    const after = (await runtime.store.state()).accounts.find(account => account.id === a.id)!;
    expect(after.autoResetBeforeExpiry).toBe(false);expect(after.autoResetPermissionId).toMatch(/^[a-f0-9-]{36}$/);expect(after.autoResetPermissionId).toBe(disabled.autoResetPermissionId);expect(ports.rawUse).not.toHaveBeenCalled();
  });
  it("checks enabled accounts without an open Codex page and throttles the check to one minute", async () => {
    const { runtime, a, tick } = await setup();ports.confirm.mockResolvedValue("允许自动使用");await runtime.setAutoReset(a.id, true);
    ports.auto.mockResolvedValue({ checked: 1, used: 1, failed: 0 });const changed = vi.fn();runtime.onChange(changed);
    await tick();expect(ports.auto).toHaveBeenCalledTimes(1);expect(changed).toHaveBeenCalled();expect(runtime.message).toMatch(/自动.*1.*重置卡/);
    await tick();vi.setSystemTime(Date.now() + 59999);await tick();expect(ports.auto).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 1);await tick();expect(ports.auto).toHaveBeenCalledTimes(2);expect(ports.inUse).toHaveBeenCalled();
  });
  it("publishes a checked-but-unused result without treating an ordinary refresh as auto authorization", async () => {
    const { runtime, a, tick } = await setup();ports.confirm.mockResolvedValue("允许自动使用");await runtime.setAutoReset(a.id, true);
    ports.auto.mockResolvedValue({ checked: 1, used: 0, failed: 0 });const changed = vi.fn();runtime.onChange(changed);await tick();expect(changed).toHaveBeenCalled();
    ports.auto.mockClear();await runtime.refreshAll();expect(ports.auto).not.toHaveBeenCalled();expect(ports.rawUse).not.toHaveBeenCalled();
  });
  it("does not reenter an automatic check while its preceding tick is running", async () => {
    const { runtime, a, tick } = await setup();ports.confirm.mockResolvedValue("允许自动使用");await runtime.setAutoReset(a.id, true);let release!: (value: { checked: number; used: number; failed: number }) => void;
    ports.auto.mockImplementation(() => new Promise(done => { release = done; }));const first = tick();await vi.waitFor(() => expect(ports.auto).toHaveBeenCalledTimes(1));
    vi.setSystemTime(Date.now() + 120000);await tick();expect(ports.auto).toHaveBeenCalledTimes(1);release({ checked: 1, used: 0, failed: 0 });await first;
  });
  it("does not accept a webview confirmed flag as native consent and rejects invalid toggle parameters", async () => {
    const { runtime, a } = await setup();const panel = new Panel(runtime, { fsPath: "fixture" } as vscode.Uri);panels.push(panel);
    const handle = (value: unknown) => (panel as unknown as { handle(value: unknown): Promise<void> }).handle(value);
    await handle({ type: "auto_reset", id: a.id, enabled: true, confirmed: true });
    expect(ports.confirm).toHaveBeenCalledTimes(1);expect((await runtime.store.state()).accounts.find(account => account.id === a.id)?.autoResetBeforeExpiry).not.toBe(true);
    for (const value of [{ type: "auto_reset", id: "bad", enabled: true }, { type: "auto_reset", id: a.id, enabled: "true" }, { type: "auto_reset", id: "x".repeat(64), enabled: true }]) await expect(handle(value)).rejects.toThrow();
    expect(ports.confirm).toHaveBeenCalledTimes(1);expect(ports.rawUse).not.toHaveBeenCalled();
  });
});
