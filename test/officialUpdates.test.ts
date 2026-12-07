import { beforeEach, expect, it, vi } from "vitest";
const ports = vi.hoisted(() => ({
  official: undefined as { extensionPath: string; packageJSON: { version: string } } | undefined,
  changed: () => {},
  unsubscribe: vi.fn(),
  history: vi.fn<(...args: string[]) => Promise<boolean>>(),
  bridge: vi.fn<(...args: string[]) => Promise<boolean>>(),
  execute: vi.fn(),
}));
vi.mock("vscode", () => ({ extensions: {
  getExtension: (id: string) => id === "openai.chatgpt" ? ports.official : undefined,
  onDidChange: (listener: () => void) => { ports.changed = listener; return { dispose: ports.unsubscribe }; },
}, commands: { executeCommand: ports.execute } }));
vi.mock("../src/historyPatch", () => ({ installOfficialHistory: ports.history }));
vi.mock("../src/bridgePatch", () => ({ installOfficialBridge: ports.bridge, officialBridgeVersion: "known-version" }));
import { watchOfficialUpdates } from "../src/officialUpdates";

beforeEach(() => {
  ports.official = { extensionPath: "C:/official/current", packageJSON: { version: "known-version" } };
  ports.changed = () => {};
  ports.history.mockReset().mockResolvedValue(false);
  ports.bridge.mockReset().mockResolvedValue(false);
  ports.unsubscribe.mockReset(); ports.execute.mockReset();
});

it("checks the active official extension at startup without reloading a window", async () => {
  ports.history.mockResolvedValue(true);
  ports.bridge.mockResolvedValue(true);
  const notice = vi.fn();
  const watcher = watchOfficialUpdates("C:/helper", notice);
  await watcher.ready;
  expect(ports.history).toHaveBeenCalledWith("C:/official/current");
  expect(ports.bridge).toHaveBeenCalledWith("C:/official/current", "C:/helper");
  expect(notice).toHaveBeenCalledWith(expect.stringContaining("历史"));
  expect(ports.execute).not.toHaveBeenCalled();
  watcher.dispose();
});

it("repairs both the history page and bridge for the Rspack release", async () => {
  ports.official = { extensionPath: "C:/official/rspack", packageJSON: { version: "26.1201.41126" } };
  const watcher = watchOfficialUpdates("C:/helper", vi.fn());
  await watcher.ready;
  expect(ports.history).toHaveBeenCalledWith("C:/official/rspack");
  expect(ports.bridge).toHaveBeenCalledWith("C:/official/rspack", "C:/helper");
  watcher.dispose();
});

it("rechecks a newly selected version and only applies structural history to unknown versions", async () => {
  const watcher = watchOfficialUpdates("C:/helper", vi.fn());
  await watcher.ready;
  ports.official = { extensionPath: "C:/official/new-version", packageJSON: { version: "future-version" } };
  ports.changed();
  await watcher.check();
  expect(ports.history).toHaveBeenLastCalledWith("C:/official/new-version");
  expect(ports.bridge).toHaveBeenCalledTimes(1);
  expect(ports.execute).not.toHaveBeenCalled();
  watcher.dispose();
});

it("revalidates the same path after a reinstall instead of keeping a permanent version cache", async () => {
  const watcher = watchOfficialUpdates("C:/helper", vi.fn());
  await watcher.ready;
  ports.changed();
  await watcher.check();
  expect(ports.history.mock.calls.length).toBeGreaterThan(1);
  watcher.dispose();
});

it("serializes manual repair with update checks and resolves the target when each run starts", async () => {
  let release!: (value: boolean) => void;
  ports.history.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const watcher = watchOfficialUpdates("C:/helper", vi.fn());
  await vi.waitFor(() => expect(ports.history).toHaveBeenCalledTimes(1));
  ports.official = { extensionPath: "C:/official/after-update", packageJSON: { version: "future-version" } };
  ports.changed();
  const manual = watcher.check();
  expect(ports.history).toHaveBeenCalledTimes(1);
  release(true);
  await watcher.ready; await manual;
  expect(ports.history.mock.calls.map(call => call[0])).toEqual(["C:/official/current", "C:/official/after-update", "C:/official/after-update"]);
  expect(ports.bridge).not.toHaveBeenCalled();
  watcher.dispose();
});

it("reports an automatic failure without failing activation and can retry later", async () => {
  ports.history.mockRejectedValueOnce(new Error("page structure changed"));
  const notice = vi.fn();
  const watcher = watchOfficialUpdates("C:/helper", notice);
  await expect(watcher.ready).resolves.toBeUndefined();
  expect(notice).toHaveBeenCalledWith(expect.stringContaining("page structure changed"));
  expect(ports.bridge).not.toHaveBeenCalled();
  await watcher.check();
  expect(ports.bridge).toHaveBeenCalledTimes(1);
  watcher.dispose();
});

it("does not apply a bridge or post a completion notice after disposal", async () => {
  let release!: (value: boolean) => void;
  ports.history.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const notice = vi.fn();
  const watcher = watchOfficialUpdates("C:/helper", notice);
  await vi.waitFor(() => expect(ports.history).toHaveBeenCalledTimes(1));
  watcher.dispose(); ports.changed(); release(true);
  await watcher.ready; await watcher.check();
  expect(ports.bridge).not.toHaveBeenCalled();
  expect(ports.history).toHaveBeenCalledTimes(1);
  expect(notice).not.toHaveBeenCalled();
  expect(ports.unsubscribe).toHaveBeenCalledOnce();
});

it("does nothing when the official extension is absent", async () => {
  ports.official = undefined;
  const watcher = watchOfficialUpdates("C:/helper", vi.fn());
  await watcher.ready;
  expect(ports.history).not.toHaveBeenCalled();
  expect(ports.bridge).not.toHaveBeenCalled();
  watcher.dispose();
});
