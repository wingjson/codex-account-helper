import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as vscode from "vscode";
import type { AuthFile } from "../src/models";
vi.mock("vscode", () => ({}));
import { Store } from "../src/store";
import { parseAuth } from "../src/accounts";
import { withLock } from "../src/coordination";
import { AuthRefreshError, authVersion, CredentialManager } from "../src/credentials";

const roots: string[] = [];
const issued = Math.floor(Date.now() / 1000);
const jwt = (value: Record<string, unknown>) => `e30.${Buffer.from(JSON.stringify(value)).toString("base64url")}.fixture`;
const auth = (account = "a", generation = 0, at = issued): AuthFile => ({
  auth_mode: "chatgpt", OPENAI_API_KEY: null,
  tokens: {
    id_token: jwt({ email: `${account}@example.invalid`, "https://api.openai.com/auth": { chatgpt_account_id: account } }),
    access_token: jwt({ iat: at, exp: at + 3600, generation }), refresh_token: `fixture-refresh-${account}-${generation}`, account_id: account,
  },
  last_refresh: new Date(at * 1000).toISOString(),
});

afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "helper-credentials-")); roots.push(root);
  const home = join(root, "codex"); await mkdir(home);
  const secrets = new Map<string, string>();
  const store = new Store({ globalStorageUri: { fsPath: join(root, "store") }, secrets: {
    get: async (key: string) => secrets.get(key), store: async (key: string, value: string) => { secrets.set(key, value); },
  } } as unknown as vscode.ExtensionContext);
  const a = parseAuth(auth()), b = parseAuth(auth("b"));
  await store.saveAuth(a.account.id, a.auth); await store.saveAuth(b.account.id, b.auth);
  await store.update(state => ({ ...state, accounts: [a.account, b.account] }));
  const native = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const manager = new CredentialManager(store, home, native);
  const official = join(home, "auth.json");
  const writeOfficial = (value: AuthFile) => writeFile(official, JSON.stringify(value));
  const readOfficial = async () => JSON.parse(await readFile(official, "utf8")) as AuthFile;
  const held = <T>(id: string, action: () => Promise<T>) => withLock(store.directory, `credential-${id}`, action);
  const imported = async (value: AuthFile) => { const file = join(root, "import.json"); await writeFile(file, JSON.stringify(value)); return manager.importFile(file); };
  return { root, home, store, a, b, native, manager, official, writeOfficial, readOfficial, held, imported };
}

describe("externally managed credential generations", () => {
  it("discovers a newer inactive owner snapshot and clears only its old-generation quarantine", async () => {
    const { store, home, a, b, writeOfficial, held, native } = await setup();
    await writeOfficial(b.auth);
    await store.update(state => ({ ...state, accounts: state.accounts.map(item => item.id === a.account.id
      ? { ...item, authRefreshFailure: { version: authVersion(a.auth), message: "旧认证不可续期" } } : item) }));
    const latest = auth("a", 2, issued + 120);
    const owner = vi.fn().mockResolvedValue({ auth: latest, renewalManaged: true });
    const manager = new CredentialManager(store, home, native, owner);
    const perform = vi.fn();
    expect(await held(a.account.id, () => manager.refresh(a.auth, perform))).toEqual(latest);
    expect(await store.auth(a.account.id)).toEqual(latest);
    expect((await store.state()).accounts[0]?.authRefreshFailure).toBeUndefined();
    expect(perform).not.toHaveBeenCalled(); expect(native).not.toHaveBeenCalled();
  });

  it.each([false, true])("leaves renewal to a live external keeper for expired credentials, active=%s", async active => {
    const { store, home, a, b, writeOfficial, held, native } = await setup();
    const expired = auth("a", 1, 1); await store.saveAuth(a.account.id, expired);
    await writeOfficial(active ? expired : b.auth);
    const owner = vi.fn().mockResolvedValue({ auth: expired, renewalManaged: true });
    const manager = new CredentialManager(store, home, native, owner), perform = vi.fn();
    await expect(held(a.account.id, () => manager.refresh(expired, perform))).rejects.toThrow(/Cockpit/);
    expect(perform).not.toHaveBeenCalled(); expect(native).not.toHaveBeenCalled();
    expect((await store.state()).accounts[0]?.authRefreshFailure).toBeUndefined();
  });

  it("does not force-renew a healthy externally managed token or overwrite the official file", async () => {
    const { store, home, a, writeOfficial, readOfficial, held, native } = await setup();
    await writeOfficial(a.auth);
    const owner = vi.fn().mockResolvedValue({ auth: a.auth, renewalManaged: true });
    const manager = new CredentialManager(store, home, native, owner), perform = vi.fn();
    expect(await held(a.account.id, () => manager.refresh(a.auth, perform))).toEqual(a.auth);
    expect(await readOfficial()).toEqual(a.auth);
    expect(perform).not.toHaveBeenCalled(); expect(native).not.toHaveBeenCalled();
  });

  it("synchronizes the owner's newest outgoing generation without overwriting local policies", async () => {
    const { store, home, a, writeOfficial, native } = await setup(); await writeOfficial(a.auth);
    const latest = auth("a", 1, issued + 60);
    const manager = new CredentialManager(store, home, native, async () => ({ auth: latest, renewalManaged: true }));
    await withLock(store.directory, "switch", () => manager.syncCurrentLocked());
    expect(await store.auth(a.account.id)).toEqual(latest);
  });

  it("rejects an external identity mismatch and preserves helper and official credentials", async () => {
    const { store, home, a, b, writeOfficial, readOfficial, held, native } = await setup(); await writeOfficial(b.auth);
    const manager = new CredentialManager(store, home, native, async () => ({ auth: b.auth, renewalManaged: true }));
    await expect(held(a.account.id, () => manager.load(a.account.id))).rejects.toThrow(/身份/);
    expect(await store.auth(a.account.id)).toEqual(a.auth); expect(await readOfficial()).toEqual(b.auth);
  });

  it("does not roll a newer helper generation back to an older external snapshot", async () => {
    const { store, home, a, b, writeOfficial, held, native } = await setup(); await writeOfficial(b.auth);
    const latest = auth("a", 2, issued + 120); await store.saveAuth(a.account.id, latest);
    const manager = new CredentialManager(store, home, native, async () => ({ auth: a.auth, renewalManaged: true }));
    expect(await held(a.account.id, () => manager.load(a.account.id))).toEqual(latest);
  });

  it("does not mistake a later file-refresh timestamp for a newer access-token generation", async () => {
    const { store, home, a, b, writeOfficial, held, native } = await setup(); await writeOfficial(b.auth);
    const latest = auth("a", 2, issued + 120); await store.saveAuth(a.account.id, latest);
    const stale = { ...a.auth, last_refresh: new Date((issued + 300) * 1000).toISOString() };
    const manager = new CredentialManager(store, home, native, async () => ({ auth: stale, renewalManaged: true }));
    expect(await held(a.account.id, () => manager.load(a.account.id))).toEqual(latest);
  });

  it("continues standalone inactive renewal when the external keeper is stopped", async () => {
    const { store, home, a, b, writeOfficial, held, native } = await setup(); await writeOfficial(b.auth);
    const manager = new CredentialManager(store, home, native, async () => ({ auth: a.auth, renewalManaged: false }));
    const latest = auth("a", 1, issued + 60), perform = vi.fn().mockResolvedValue(latest);
    expect(await held(a.account.id, () => manager.refresh(a.auth, perform))).toEqual(latest);
    expect(perform).toHaveBeenCalledTimes(1); expect(native).not.toHaveBeenCalled();
  });
});

describe("shared Codex credential coordination", () => {
  it("versions tokens without exposing tokens and ignores a timestamp-only rewrite", () => {
    const first = auth(); expect(authVersion(first)).toMatch(/^[a-f0-9]{64}$/);
    expect(authVersion({ ...first, last_refresh: "2099-01-01T00:00:00Z" })).toBe(authVersion(first));
    expect(authVersion(auth("a", 1))).not.toBe(authVersion(first));
  });
  it("loads the matching official generation into safe storage and clears an older failure", async () => {
    const { a, store, manager, writeOfficial, held } = await setup();
    await store.update(state => ({ ...state, accounts: state.accounts.map(item => item.id === a.account.id ? { ...item, authRefreshFailure: { version: authVersion(a.auth), message: "登录需要更新" } } : item) }));
    const latest = auth("a", 1, issued + 60); await writeOfficial(latest);
    expect(await held(a.account.id, () => manager.load(a.account.id))).toEqual(latest);
    expect(await store.auth(a.account.id)).toEqual(latest);
    expect((await store.state()).accounts[0]?.authRefreshFailure).toBeUndefined();
  });
  it("preserves account policies, task metadata and order while synchronizing rotated credentials", async () => {
    const { a, b, store, manager, writeOfficial, held } = await setup();
    await store.update(state => ({ ...state, generation: "switch-fixture", activeId: a.account.id, accounts: state.accounts.map(item => item.id === a.account.id ? {
      ...item, enabled: false, quota: { weekly: 72, checkedAt: 123 }, autoResetBeforeExpiry: true, autoResetPermissionId: "consent-fixture",
      resetAttempts: [{ creditId: "card-fixture", requestId: "request-fixture", state: "unknown", startedAt: 123 }],
      authRefreshFailure: { version: authVersion(a.auth), message: "需要登录" },
    } : item) }));
    const before = await store.state(); await writeOfficial(auth("a", 1, issued + 60)); await held(a.account.id, () => manager.load(a.account.id));
    const after = await store.state();
    expect(after.accounts.map(item => item.id)).toEqual([a.account.id, b.account.id]);
    expect(after).toEqual({ ...before, accounts: [{ ...before.accounts[0]!, authRefreshFailure: undefined }, before.accounts[1]!] });
  });
  it("does not replace an inactive account with a different official account", async () => {
    const { a, b, manager, writeOfficial, held } = await setup(); await writeOfficial(b.auth);
    expect(await held(a.account.id, () => manager.load(a.account.id))).toEqual(a.auth);
  });
  it("rejects identity-mismatched stored credentials", async () => {
    const { a, b, store, manager, held } = await setup(); await store.saveAuth(a.account.id, b.auth);
    await expect(held(a.account.id, () => manager.load(a.account.id))).rejects.toThrow(/身份/);
  });
  it("saves the outgoing official account while already inside the switch lock", async () => {
    const { a, store, manager, writeOfficial } = await setup(); const latest = auth("a", 2, issued + 120); await writeOfficial(latest);
    await withLock(store.directory, "switch", () => manager.syncCurrentLocked());
    expect(await store.auth(a.account.id)).toEqual(latest);
  });
  it("does not silently import an unknown outgoing identity", async () => {
    const { store, manager, writeOfficial } = await setup(); await writeOfficial(auth("unknown"));
    await withLock(store.directory, "switch", () => manager.syncCurrentLocked());
    expect((await store.state()).accounts).toHaveLength(2);
  });
  it("reuses a changed official generation without either refresh operation", async () => {
    const { a, manager, native, writeOfficial, held } = await setup(); const latest = auth("a", 1, issued + 60); await writeOfficial(latest);
    const perform = vi.fn<(value: AuthFile) => Promise<AuthFile>>().mockResolvedValue(auth("a", 9));
    expect(await held(a.account.id, () => manager.refresh(a.auth, perform))).toEqual(latest);
    expect(perform).not.toHaveBeenCalled(); expect(native).not.toHaveBeenCalled();
  });
  it("refreshes an active generation only through native Codex and persists its changed file", async () => {
    const { a, manager, store, native, writeOfficial, held } = await setup(); await writeOfficial(a.auth);
    const latest = auth("a", 1, issued + 60); native.mockImplementation(() => writeOfficial(latest)); const perform = vi.fn();
    expect(await held(a.account.id, () => manager.refresh(a.auth, perform))).toEqual(latest);
    expect(native).toHaveBeenCalledTimes(1); expect(perform).not.toHaveBeenCalled(); expect(await store.auth(a.account.id)).toEqual(latest);
  });
  it("holds the switch lease while native refresh is pending before allowing another account import", async () => {
    const { a, b, manager, native, store, writeOfficial, readOfficial, held, imported } = await setup(); await writeOfficial(a.auth);
    let started!: () => void, release!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const latest = auth("a", 1, issued + 60), importedB = auth("b", 1, issued + 60);
    native.mockImplementation(async () => { started(); await gate; await writeOfficial(latest); });
    const renewing = held(a.account.id, () => manager.refresh(a.auth, vi.fn())); await ready;
    let importFinished = false;
    const importing = imported(importedB).then(value => { importFinished = true; return value; });
    await new Promise(resolve => setTimeout(resolve, 35));
    expect(importFinished).toBe(false); expect(await readOfficial()).toEqual(a.auth); expect(await store.auth(b.account.id)).toEqual(b.auth);
    release(); expect(await renewing).toEqual(latest); await importing;
    expect(importFinished).toBe(true); expect(await store.auth(a.account.id)).toEqual(latest);
    expect(await store.auth(b.account.id)).toEqual(importedB); expect(await readOfficial()).toEqual(latest);
  });
  it("does not claim success when native refresh leaves the same tokens", async () => {
    const { a, manager, writeOfficial, held } = await setup(); await writeOfficial(a.auth);
    await expect(held(a.account.id, () => manager.refresh(a.auth, vi.fn()))).rejects.toThrow(/更新|刷新/);
  });
  it("rejects a native changed generation with expired or unknown access expiry", async () => {
    const { a, manager, native, writeOfficial, held } = await setup(); await writeOfficial(a.auth);
    native.mockImplementation(() => writeOfficial(auth("a", 1, 1)));
    await expect(held(a.account.id, () => manager.refresh(a.auth, vi.fn()))).rejects.toThrow(/有效|过期|刷新/);
    await writeOfficial(a.auth); native.mockImplementation(() => writeOfficial({ ...auth("a", 2), tokens: { ...auth("a", 2).tokens, access_token: "opaque-fixture" } }));
    await expect(held(a.account.id, () => manager.refresh(a.auth, vi.fn()))).rejects.toThrow(/有效|刷新/);
  });
  it("does not save another account returned by native refresh", async () => {
    const { a, b, manager, native, store, writeOfficial, held } = await setup(); await writeOfficial(a.auth); native.mockImplementation(() => writeOfficial(b.auth));
    await expect(held(a.account.id, () => manager.refresh(a.auth, vi.fn()))).rejects.toThrow(/身份|账号/);
    expect(await store.auth(a.account.id)).toEqual(a.auth);
  });
  it("refreshes an inactive account without overwriting the active official file", async () => {
    const { a, b, manager, store, native, writeOfficial, readOfficial, held } = await setup(); await writeOfficial(b.auth);
    const latest = auth("a", 1, issued + 60); const perform = vi.fn().mockResolvedValue(latest);
    expect(await held(a.account.id, () => manager.refresh(a.auth, perform))).toEqual(latest);
    expect(perform).toHaveBeenCalledOnce(); expect(native).not.toHaveBeenCalled(); expect(await readOfficial()).toEqual(b.auth); expect(await store.auth(a.account.id)).toEqual(latest);
  });
  it("preserves a changed official generation written during an inactive refresh", async () => {
    const { a, b, manager, store, writeOfficial, readOfficial, held } = await setup(); await writeOfficial(b.auth);
    const external = auth("a", 2, issued + 120);
    const perform = vi.fn().mockImplementation(async () => { await writeOfficial(external); return auth("a", 1, issued + 60); });
    expect(await held(a.account.id, () => manager.refresh(a.auth, perform))).toEqual(external);
    expect(await readOfficial()).toEqual(external); expect(await store.auth(a.account.id)).toEqual(external);
  });
  it("preserves a changed stored generation written during a refresh", async () => {
    const { a, manager, store, held } = await setup(); const external = auth("a", 2, issued + 120);
    const perform = vi.fn().mockImplementation(async () => { await store.saveAuth(a.account.id, external); return auth("a", 1, issued + 60); });
    expect(await held(a.account.id, () => manager.refresh(a.auth, perform))).toEqual(external); expect(await store.auth(a.account.id)).toEqual(external);
  });
  it("quarantines a terminal rejection per generation and never submits it a second time", async () => {
    const { a, manager, store, held } = await setup(); const perform = vi.fn().mockRejectedValue(new AuthRefreshError("登录凭据已失效，请重新登录。", true));
    await expect(held(a.account.id, () => manager.refresh(a.auth, perform))).rejects.toThrow(/重新登录/);
    await expect(held(a.account.id, () => manager.refresh(a.auth, perform))).rejects.toThrow(/重新登录/);
    expect(perform).toHaveBeenCalledOnce(); expect((await store.state()).accounts[0]?.authRefreshFailure).toEqual({ version: authVersion(a.auth), message: "登录凭据已失效，请重新登录。" });
    expect(JSON.stringify(await store.state())).not.toContain("fixture-refresh");
  });
  it("does not quarantine an external credential update after a terminal rejection", async () => {
    const { a, manager, store, held } = await setup(); const external = auth("a", 1, issued + 60);
    const perform = vi.fn().mockImplementation(async () => { await store.saveAuth(a.account.id, external); throw new AuthRefreshError("登录凭据已失效。", true); });
    expect(await held(a.account.id, () => manager.refresh(a.auth, perform))).toEqual(external); expect((await store.state()).accounts[0]?.authRefreshFailure).toBeUndefined();
  });
  it("does not quarantine transient network failures", async () => {
    const { a, manager, store, held } = await setup(); const perform = vi.fn().mockRejectedValueOnce(new AuthRefreshError("连接失败，请稍后重试。", false)).mockResolvedValueOnce(auth("a", 1));
    await expect(held(a.account.id, () => manager.refresh(a.auth, perform))).rejects.toThrow(/连接失败/);
    expect((await store.state()).accounts[0]?.authRefreshFailure).toBeUndefined();
    expect(await held(a.account.id, () => manager.refresh(a.auth, perform))).toEqual(auth("a", 1)); expect(perform).toHaveBeenCalledTimes(2);
  });
  it("quarantines a terminal native failure without posting an inactive refresh", async () => {
    const { a, manager, native, writeOfficial, held } = await setup(); await writeOfficial(a.auth);
    native.mockRejectedValue(new AuthRefreshError("当前登录凭据无法继续刷新，请重新登录。", true)); const perform = vi.fn();
    await expect(held(a.account.id, () => manager.refresh(a.auth, perform))).rejects.toThrow(/重新登录/);
    await expect(held(a.account.id, () => manager.refresh(a.auth, perform))).rejects.toThrow(/重新登录/);
    expect(native).toHaveBeenCalledOnce(); expect(perform).not.toHaveBeenCalled();
  });
  it("keeps a terminal marker during a same-generation read and clears it after native file advances", async () => {
    const { a, manager, store, writeOfficial, held } = await setup(); await writeOfficial(a.auth);
    await store.update(state => ({ ...state, accounts: state.accounts.map(item => item.id === a.account.id ? { ...item, authRefreshFailure: { version: authVersion(a.auth), message: "重新登录" } } : item) }));
    expect(await held(a.account.id, () => manager.load(a.account.id))).toEqual(a.auth);
    expect((await store.state()).accounts[0]?.authRefreshFailure).toBeDefined();
    const latest = auth("a", 1, issued + 60); await writeOfficial(latest);
    expect(await held(a.account.id, () => manager.load(a.account.id))).toEqual(latest);
    expect((await store.state()).accounts[0]?.authRefreshFailure).toBeUndefined();
  });
  it("refreshes an account with no official file and never creates that file", async () => {
    const { a, manager, official, held } = await setup(); const latest = auth("a", 1);
    expect(await held(a.account.id, () => manager.refresh(a.auth, vi.fn().mockResolvedValue(latest)))).toEqual(latest);
    await expect(readFile(official)).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("rejects malformed official state rather than treating it as an inactive account", async () => {
    const { a, manager, official, held } = await setup(); await writeFile(official, "invalid-json");
    await expect(held(a.account.id, () => manager.load(a.account.id))).rejects.toThrow(/登录|认证/);
  });
  it("does not accept a different identity from an inactive renewal", async () => {
    const { a, b, manager, store, held } = await setup();
    await expect(held(a.account.id, () => manager.refresh(a.auth, vi.fn().mockResolvedValue(b.auth)))).rejects.toThrow(/身份/);
    expect(await store.auth(a.account.id)).toEqual(a.auth);
  });
  it("applies a newer explicit import to the active account and clears quarantine", async () => {
    const { a, store, manager, writeOfficial, readOfficial, imported } = await setup(); await writeOfficial(a.auth);
    await store.update(state => ({ ...state, accounts: state.accounts.map(item => item.id === a.account.id ? { ...item, authRefreshFailure: { version: authVersion(a.auth), message: "登录需要更新" } } : item) }));
    const latest = auth("a", 1, issued + 60); expect((await imported(latest)).id).toBe(a.account.id);
    expect(await readOfficial()).toEqual(latest); expect(await store.auth(a.account.id)).toEqual(latest); expect((await store.state()).accounts[0]?.authRefreshFailure).toBeUndefined();
  });
  it("does not roll back known newer live credentials on an old file import", async () => {
    const { a, store, writeOfficial, readOfficial, imported } = await setup(); const latest = auth("a", 2, issued + 120); await writeOfficial(latest);
    await imported(a.auth); expect(await readOfficial()).toEqual(latest); expect(await store.auth(a.account.id)).toEqual(latest);
  });
  it("does not replace another active account during an inactive import", async () => {
    const { a, b, store, writeOfficial, readOfficial, imported } = await setup(); await writeOfficial(b.auth); const latest = auth("a", 1, issued + 60);
    await imported(latest); expect(await readOfficial()).toEqual(b.auth); expect(await store.auth(a.account.id)).toEqual(latest);
  });
  it("uses access-token issue times to avoid rolling back an import without last_refresh", async () => {
    const { a, store, writeOfficial, readOfficial, imported } = await setup();
    const latest = auth("a", 2, issued + 120), incoming = auth("a", 1, issued + 60); delete latest.last_refresh; delete incoming.last_refresh;
    await writeOfficial(latest); await imported(incoming);
    expect(await readOfficial()).toEqual(latest); expect(await store.auth(a.account.id)).toEqual(latest);
  });
  it("imports a new inactive account without touching the current login", async () => {
    const { b, store, writeOfficial, readOfficial, imported } = await setup(); await writeOfficial(b.auth);
    const incoming = auth("new"); const account = await imported(incoming);
    expect((await store.state()).accounts).toHaveLength(3); expect(await store.auth(account.id)).toEqual(incoming); expect(await readOfficial()).toEqual(b.auth);
  });
  it("keeps a same-generation import quarantined instead of retrying a spent token", async () => {
    const { a, store, manager, held, imported } = await setup();
    await store.update(state => ({ ...state, accounts: state.accounts.map(item => item.id === a.account.id ? { ...item, authRefreshFailure: { version: authVersion(a.auth), message: "重新登录" } } : item) }));
    await imported(a.auth); expect((await store.state()).accounts[0]?.authRefreshFailure?.version).toBe(authVersion(a.auth));
    const perform = vi.fn(); await expect(held(a.account.id, () => manager.refresh(a.auth, perform))).rejects.toThrow(/重新登录/); expect(perform).not.toHaveBeenCalled();
  });
  it("waits for an ongoing refresh during import and preserves its newer result", async () => {
    const { a, manager, store, root, held } = await setup(); let release!: () => void; let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; }); const gate = new Promise<void>(resolve => { release = resolve; });
    const renewing = held(a.account.id, () => manager.refresh(a.auth, async () => { started(); await gate; return auth("a", 1, issued + 60); }));
    await ready; const file = join(root, "old-import.json"); await writeFile(file, JSON.stringify(a.auth)); const importing = manager.importFile(file);
    release(); await Promise.all([renewing, importing]); expect(await store.auth(a.account.id)).toEqual(auth("a", 1, issued + 60));
  });
});
