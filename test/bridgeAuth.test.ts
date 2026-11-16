import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";

const ports = vi.hoisted(() => ({ commands: vi.fn(), execute: vi.fn() }));
vi.mock("vscode", () => ({ commands: { getCommands: ports.commands, executeCommand: ports.execute } }));
import * as client from "../src/bridge";

const host = createRequire(import.meta.url)("../media/official-bridge.cjs");

beforeEach(() => { ports.commands.mockResolvedValue(["codexAccountHelper.bridge"]);ports.execute.mockReset(); });
afterEach(() => vi.useRealTimers());

function nativeBridge(getAuthStatus: ReturnType<typeof vi.fn>) {
  let handler: (request: { action: string }) => Promise<unknown> = async () => undefined;
  const provider = { sidebarViews: [], editorPanels: new Map(), handleMessage: vi.fn(), authTokenProvider: { getAuthStatus } };
  host.install(provider, { commands: { registerCommand: (_name: string, action: typeof handler) => { handler = action;return { dispose() {} }; } } }, { subscriptions: [] });
  return handler;
}

describe("native auth refresh ownership boundary", () => {
  it("asks the existing official auth manager and never returns its raw credential", async () => {
    const getAuthStatus = vi.fn().mockResolvedValue({ authToken: "private-fixture-access", authMethod: "chatgpt" });
    const result = await nativeBridge(getAuthStatus)({ action: "refresh-auth" });
    expect(getAuthStatus).toHaveBeenCalledWith({ refreshToken: true });
    expect(result).toEqual({ version: 2, refreshed: true });
    expect(JSON.stringify(result)).not.toContain("private-fixture");
  });
  it("signals reauthentication when native refresh has no usable token", async () => {
    const result = await nativeBridge(vi.fn().mockResolvedValue({ authToken: null }))({ action: "refresh-auth" });
    expect(result).toEqual({ version: 2, refreshed: false, reauthenticate: true });
  });
  it("redacts untrusted native auth errors", async () => {
    const error = await nativeBridge(vi.fn().mockRejectedValue(new Error("private-fixture-token")))({ action: "refresh-auth" }).catch(value => value as Error);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).not.toContain("private-fixture");
  });
  it("never refreshes authentication from ordinary usage or snapshot probes", async () => {
    const getAuthStatus = vi.fn();const bridge = nativeBridge(getAuthStatus);
    expect(await bridge({ action: "usage" })).toEqual({ version: 2, inUse: false });
    expect(await bridge({ action: "snapshot" })).toEqual({ version: 2, views: [] });
    expect(getAuthStatus).not.toHaveBeenCalled();
  });
});

describe("helper native auth refresh client", () => {
  it("validates the protocol and submits only the fixed refresh action", async () => {
    ports.execute.mockResolvedValue({ version: 2, refreshed: true });
    await expect(client.refreshOfficialAuth()).resolves.toBeUndefined();
    expect(ports.execute).toHaveBeenCalledWith("codexAccountHelper.bridge", { action: "refresh-auth" });
  });
  it("does not fall back to another login path when the official bridge is unavailable", async () => {
    ports.commands.mockResolvedValue([]);
    await expect(client.refreshOfficialAuth()).rejects.toThrow(/适配|刷新/);
    expect(ports.execute).not.toHaveBeenCalled();
  });
  it.each([null, { version: 1, refreshed: true }, { version: 2, refreshed: "yes" }, { version: 2, refreshed: false }])("rejects malformed auth refresh protocol %j", async response => {
    ports.execute.mockResolvedValue(response);
    await expect(client.refreshOfficialAuth()).rejects.toThrow();
  });
  it("classifies an explicit native reauthentication result as terminal", async () => {
    ports.execute.mockResolvedValue({ version: 2, refreshed: false, reauthenticate: true });
    await expect(client.refreshOfficialAuth()).rejects.toMatchObject({ name: "AuthRefreshError", terminal: true });
  });
  it("does not propagate native exception text into user-visible errors", async () => {
    ports.execute.mockRejectedValue(new Error("private-fixture-token"));
    const error = await client.refreshOfficialAuth().catch(value => value as Error);
    expect(error).toBeInstanceOf(Error);expect((error as Error).message).not.toContain("private-fixture");
  });
  it("keeps the refresh pending until the actual native request settles, even beyond 15 seconds", async () => {
    vi.useFakeTimers();let finish: (value: unknown) => void = () => {};
    ports.execute.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    let settled = false;
    const result = client.refreshOfficialAuth().then(() => { settled = true; }, error => { settled = true;return error as Error; });
    await vi.advanceTimersByTimeAsync(15001);
    expect(settled).toBe(false);expect(ports.execute).toHaveBeenCalledOnce();
    finish({ version: 2, refreshed: true });
    await expect(result).resolves.toBeUndefined();expect(settled).toBe(true);
  });
});
