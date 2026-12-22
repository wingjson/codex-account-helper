import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as vscode from "vscode";
vi.mock("vscode", () => ({}));
import { AntigravityAccounts, antigravityIdentity } from "../src/antigravityAccounts";
import type { AntigravityPort, AntigravityStatus } from "../src/antigravityNative";

let directory = "";
const rawProfile = (email: string, generation = 0) => JSON.stringify({
  auth_method: "consumer", id_token_email: email, writer_id: "fixture-writer",
  token: { access_token: "fixture-access-" + generation, refresh_token: "fixture-refresh-" + generation,
    token_type: "Bearer", expiry: "2099-01-01T00:00:00Z", expires_in: 3600 },
});
const a = rawProfile("one@example.invalid"), b = rawProfile("two@example.invalid");
beforeEach(async () => {directory = await mkdtemp(join(tmpdir(), "helper-antigravity-"));});
afterEach(async () => {await rm(directory, { recursive: true, force: true });});

function setup() {
  const secrets = new Map<string, string>();
  const context = { secrets: {
    get: async (key: string) => secrets.get(key),
    store: async (key: string, value: string) => {secrets.set(key, value);},
    delete: async (key: string) => {secrets.delete(key);},
  } } as unknown as vscode.ExtensionContext;
  let raw: string | null = a;
  const native = {
    read: vi.fn(async () => raw),
    status: vi.fn(async (): Promise<AntigravityStatus> => raw ? {email: antigravityIdentity(raw).email} : {}),
    exchange: vi.fn(async (expected: string | null, profile: string) => {if (raw !== expected) {throw new Error("fixture concurrent refresh");} raw = profile;}),
    assertIdle: vi.fn(async () => {}),
    signOut: vi.fn(async () => {raw = null;}),
    signIn: vi.fn(async () => {}),
    reload: vi.fn(async () => {}),
  } satisfies AntigravityPort;
  const notice = vi.fn();
  const manager = new AntigravityAccounts(context, directory, notice, native);
  const createWindow = () => new AntigravityAccounts(context, directory, notice, native);
  return { manager, context, secrets, native, notice, createWindow, set: (value: string | null) => {raw = value;}, get: () => raw };
}

it("saves independent accounts without putting credentials in the public state", async () => {
  const { manager, secrets, set } = setup();
  await manager.refresh(); set(b); await manager.refresh();
  const view = await manager.view();
  expect(view.accounts.map(account => account.email)).toEqual(["one@example.invalid", "two@example.invalid"]);
  expect(secrets.size).toBe(2);
  expect(JSON.stringify(view)).not.toMatch(/fixture-access|fixture-refresh|writer_id|token/);
  expect(await readFile(join(directory, "antigravity-accounts.json"), "utf8")).not.toContain("fixture-refresh");
});

it("removes the selected Antigravity snapshot offline without touching the native login or another account", async () => {
  const {manager, secrets, set, get, native, createWindow} = setup();
  await manager.refresh(); set(b); await manager.refresh();
  const id = antigravityIdentity(a).id;
  native.status.mockClear(); native.read.mockClear();
  await manager.deleteAccount(id);
  expect((await createWindow().view()).accounts.map(item => item.id)).toEqual([antigravityIdentity(b).id]);
  expect([...secrets.values()]).toEqual([b]);
  await expect(manager.deleteAccount(id)).rejects.toThrow("不存在");
  expect(native.status).not.toHaveBeenCalled();
  expect(native.read).not.toHaveBeenCalled();
  expect(native.signOut).not.toHaveBeenCalled();
  expect(native.exchange).not.toHaveBeenCalled();
  expect(native.reload).not.toHaveBeenCalled();
  expect(get()).toBe(b);
});

it("clears the saved current card without restoring it on refresh or affecting official sign-in", async () => {
  const {manager, secrets, set, get, createWindow} = setup();
  await manager.refresh(); set(b); await manager.refresh();
  await manager.deleteAccount(antigravityIdentity(b).id);
  expect((await manager.view()).currentId).toBeUndefined();
  await manager.refresh(true);
  await createWindow().refreshSavedCurrent();
  expect(get()).toBe(b);
  expect([...secrets.values()]).toEqual([a]);
  await manager.deleteAccount(antigravityIdentity(a).id);
  expect((await manager.view()).accounts).toEqual([]);
  expect(secrets.size).toBe(0);
});

it("protects a pending switch target even when deletion comes from another window", async () => {
  const {manager, set, secrets, createWindow} = setup();
  await manager.refresh(); set(b); await manager.refresh();
  const id = antigravityIdentity(a).id;
  await manager.switchAccount(id);
  await expect(createWindow().deleteAccount(id)).rejects.toThrow("切换");
  expect((await manager.view()).pendingId).toBe(id);
  expect(secrets.size).toBe(2);
});

it("hides legacy subscription dates and keeps cached quotas through a native read failure", async () => {
  const {manager, native, set, createWindow} = setup();
  const quota = {groups: [{name: "Gemini Models", buckets: [{label: "每周", remaining: 42}]}], checkedAt: Date.now()};
  native.status.mockResolvedValueOnce({email: "one@example.invalid", plan: "Pro", quota});
  await manager.refresh();
  const id = antigravityIdentity(a).id;
  const [savedAccount] = (await manager.view()).accounts;
  const index = join(directory, "antigravity-accounts.json");
  await writeFile(index, JSON.stringify({accounts: [{...savedAccount, subscriptionDate: "2099-02-01"}]}));
  set(b);
  await manager.refresh();
  set(a);
  const restored = createWindow();
  native.status.mockResolvedValueOnce({email: "one@example.invalid", quotaUnavailable: true});
  await restored.refreshSavedCurrent();
  const view = await restored.view();
  expect(view.currentId).toBe(id);
  expect(view.accounts[0]).toMatchObject({id, plan: "Pro", quota, quotaUnavailable: true});
  expect(view.accounts[0]).not.toHaveProperty("subscriptionDate");
  expect(view.accounts[1]?.quota).toBeUndefined();
});

it("refreshing an existing account updates its snapshot without adding a duplicate", async () => {
  const { manager, set, secrets } = setup();
  await manager.refresh();
  const latest = rawProfile("one@example.invalid", 2); set(latest); await manager.refresh();
  expect((await manager.view()).accounts).toHaveLength(1);
  expect(secrets.get("antigravity.account." + antigravityIdentity(a).id)).toBe(latest);
});

it("refuses a mismatch between the native service and keyring before saving", async () => {
  const { manager, native, secrets } = setup();
  native.status.mockResolvedValue({email: "someoneelse@example.invalid"});
  await expect(manager.refresh()).rejects.toThrow("不一致");
  expect(secrets.size).toBe(0);
});

it("saves and restores a Cockpit profile after matching the native sign-in", async () => {
  const {manager, native, secrets, set} = setup();
  const email = "two@example.invalid";
  const payload = Buffer.from(JSON.stringify({email})).toString("base64url");
  const profile = b.replace(`"id_token_email":"${email}"`, `"id_token":"header.${payload}.signature"`);
  await manager.refresh();
  set(profile);
  native.status.mockResolvedValueOnce({email: "one@example.invalid"});
  await expect(manager.refresh()).rejects.toThrow("账号不一致");
  expect(secrets.size).toBe(1);

  native.status.mockResolvedValueOnce({email});
  await manager.refresh();
  const id = antigravityIdentity(b).id;
  expect((await manager.view()).currentId).toBe(id);
  expect(secrets.get("antigravity.account." + id)).toBe(profile);

  set(a);
  await manager.switchAccount(id);
  expect(native.exchange).toHaveBeenCalledWith(a, profile);
});

it("adding an account saves the current login before using official sign-out and sign-in", async () => {
  const { manager, native, secrets, get } = setup();
  native.signOut.mockImplementation(async () => {
    expect(secrets.get("antigravity.account." + antigravityIdentity(a).id)).toBe(a);
  });
  await expect(manager.add()).rejects.toThrow("尚未完成退出");
  expect(native.signIn).not.toHaveBeenCalled();
  native.signOut.mockRestore();
  // The normal provider clears its native session after successful sign-out.
  const next = setup(); await next.manager.add();
  expect(next.native.signOut).toHaveBeenCalledOnce();
  expect(next.native.signIn).toHaveBeenCalledOnce();
  expect(next.get()).toBeNull();
  expect(next.secrets.get("antigravity.account." + antigravityIdentity(a).id)).toBe(a);
  expect(get()).toBe(a);
});

it("switching captures rotated outgoing credentials and waits for native confirmation after reload", async () => {
  const { manager, native, secrets, set, get, createWindow } = setup();
  await manager.refresh(); set(b); await manager.refresh();
  const latestA = rawProfile("one@example.invalid", 3); set(latestA);
  const id = antigravityIdentity(b).id;
  await manager.switchAccount(id);
  expect(native.exchange).toHaveBeenCalledWith(latestA, b);
  expect(get()).toBe(b);
  expect(secrets.get("antigravity.account." + antigravityIdentity(a).id)).toBe(latestA);
  expect(native.reload).toHaveBeenCalledOnce();
  expect((await manager.view()).pendingId).toBe(id);
  expect((await manager.view()).currentId).toBeUndefined();
  const restored = createWindow(); await restored.refreshSavedCurrent();
  expect((await restored.view()).pendingId).toBeUndefined();
  expect((await restored.view()).currentId).toBe(id);
});

it("keeps a pending request if window reload fails so the next window can confirm it", async () => {
  const { manager, native, set, get, createWindow } = setup();
  await manager.refresh(); set(b); await manager.refresh(); set(a);
  native.reload.mockRejectedValue(new Error("fixture reload unavailable"));
  await expect(manager.switchAccount(antigravityIdentity(b).id)).rejects.toThrow("手动重新加载");
  expect(get()).toBe(b);
  expect((await manager.view()).pendingId).toBe(antigravityIdentity(b).id);
  const restored = createWindow(); await restored.refreshSavedCurrent();
  expect((await restored.view()).currentId).toBe(antigravityIdentity(b).id);
});

it("running work prevents both a native credential replacement and an official sign-out", async () => {
  const { manager, native, set } = setup();
  await manager.refresh(); set(b); await manager.refresh(); set(a);
  native.assertIdle.mockRejectedValue(new Error("任务运行中"));
  await expect(manager.switchAccount(antigravityIdentity(b).id)).rejects.toThrow("运行中");
  await expect(manager.add()).rejects.toThrow("运行中");
  expect(native.exchange).not.toHaveBeenCalled();
  expect(native.signOut).not.toHaveBeenCalled();
  expect(native.reload).not.toHaveBeenCalled();
  expect((await manager.view()).pendingId).toBeUndefined();
});

it("a concurrent native refresh leaves no false pending success or reload", async () => {
  const { manager, native, set } = setup();
  await manager.refresh(); set(b); await manager.refresh(); set(a);
  native.exchange.mockRejectedValue(new Error("登录已变化"));
  await expect(manager.switchAccount(antigravityIdentity(b).id)).rejects.toThrow("已变化");
  expect((await manager.view()).pendingId).toBeUndefined();
  expect(native.reload).not.toHaveBeenCalled();
});

it("rejects a saved credential that belongs to a different account", async () => {
  const { manager, secrets, native } = setup();
  await manager.refresh();
  secrets.set("antigravity.account." + antigravityIdentity(a).id, b);
  await expect(manager.switchAccount(antigravityIdentity(a).id)).rejects.toThrow("身份不匹配");
  expect(native.exchange).not.toHaveBeenCalled();
});

it("unknown IDs never read native status or change credentials", async () => {
  const { manager, native } = setup();
  await expect(manager.switchAccount("a".repeat(64))).rejects.toThrow("尚未保存");
  await expect(manager.switchAccount("../fixture")).rejects.toThrow("标识");
  expect(native.status).not.toHaveBeenCalled();
  expect(native.exchange).not.toHaveBeenCalled();
});

it("selecting the already-current account does not reload", async () => {
  const { manager, native } = setup();
  await manager.refresh(); await manager.switchAccount(antigravityIdentity(a).id);
  expect(native.exchange).not.toHaveBeenCalled();
  expect(native.reload).not.toHaveBeenCalled();
});

it("a second window cannot overwrite a pending native account selection", async () => {
  const { manager, set, native, createWindow } = setup();
  await manager.refresh(); set(b); await manager.refresh(); set(a);
  const second = createWindow();
  await manager.switchAccount(antigravityIdentity(b).id);
  await expect(second.switchAccount(antigravityIdentity(a).id)).rejects.toThrow("尚待确认");
  expect(native.exchange).toHaveBeenCalledOnce();
});

it("duplicate clicks are rejected while a native read is in progress", async () => {
  const { manager, native } = setup();
  let finish!: () => void, started!: () => void;
  const gate = new Promise<void>(resolve => {finish = resolve;});
  const ready = new Promise<void>(resolve => {started = resolve;});
  native.status.mockImplementation(async () => {started(); await gate; return {email: "one@example.invalid"};});
  const saving = manager.refresh(); await ready;
  await expect(manager.refresh()).rejects.toThrow("等待");
  finish(); await saving;
});

it("unsupported, malformed or incomplete native profiles produce a sanitized error", () => {
  for (const profile of ["fixture-access-must-not-leak", JSON.stringify({id_token_email: "a@example.invalid", auth_method:"business"}), a.replace("refresh_token", "unexpected_field")]) {
    expect(() => antigravityIdentity(profile)).toThrow("登录记录");
    try {antigravityIdentity(profile);} catch(error) {expect(String(error)).not.toContain("fixture-access");}
  }
});

it('retains confirmation state when native write succeeds but its acknowledgement is lost', async () => {
 const {manager,native,set,createWindow}=setup();
 await manager.refresh();set(b);await manager.refresh();set(a);
 native.exchange.mockImplementation(async (_expected,profile)=>{set(profile);throw new Error('fixture acknowledgement lost');});
 await expect(manager.switchAccount(antigravityIdentity(b).id)).rejects.toThrow('目标登录已写入');
 expect((await manager.view()).pendingId).toBe(antigravityIdentity(b).id);
 expect((await manager.view()).currentId).toBeUndefined();
 const restored=createWindow();await restored.refreshSavedCurrent();
 expect((await restored.view()).currentId).toBe(antigravityIdentity(b).id);
});
