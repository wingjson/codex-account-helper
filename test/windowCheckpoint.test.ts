import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as vscode from "vscode";

const ports = vi.hoisted(() => ({ ids: ["original"], state: vi.fn(), open: vi.fn(), warn: vi.fn() }));
vi.mock("vscode", () => ({
  workspace: {workspaceFolders: [{uri: {fsPath: "work"}}], getConfiguration: () => ({get: () => true})},
  window: {showWarningMessage: ports.warn},
}));
vi.mock("../src/sessions", () => ({
  codexHome: () => "home", openSessionIds: () => ports.ids, readSessionState: ports.state, openSession: ports.open,
}));
import { Store, workspaceKey } from "../src/store";
import { inspectPreviousWindow } from "../src/windowCheckpoint";

let root: string, store: Store, context: vscode.ExtensionContext;
const log = {info: vi.fn(), warn: vi.fn()} as unknown as vscode.LogOutputChannel;
const current = "20261125T111547", prior = "20261125T084829";
const location = (session: string, window: string) => join(root, "logs", session, window, "exthost", "helper");
async function save(window: string, id = "original", session = prior) {
  const path = location(session, window);
  await mkdir(path, {recursive: true});
  const key = workspaceKey("home", path);
  await store.saveViews(key, {pending: true, items: [{id, column: 2, surface: "editor", active: true}]});
  await store.saveRecovery(key, [{workspace: key, id, turnId: "old-turn", phase: "pending"}]);
  return key;
}
beforeEach(async () => {
  vi.clearAllMocks();
  root = await mkdtemp(join(tmpdir(), "helper-window-checkpoint-"));
  const state = new Map<string, unknown>();
  context = {globalStorageUri: {fsPath: join(root, "storage")}, logUri: {fsPath: location(current, "window1")},
    workspaceState: {get: (k: string) => state.get(k), update: async (k: string, v: unknown) => {state.set(k, v);}},
  } as unknown as vscode.ExtensionContext;
  store = new Store(context);
  await mkdir(context.logUri.fsPath, {recursive: true});
  ports.state.mockResolvedValue({turnId: "old-turn", running: false, outcome: "interrupted"});
  ports.warn.mockResolvedValue("查看原对话");
});
afterEach(async () => {await rm(root, {recursive: true, force: true});});

it("完整重启后通过已打开的同一编辑页找到断点，即使窗口编号变化，也只提示并打开一次", async () => {
  const key = await save("window2");
  await save("window1", "unrelated");
  await inspectPreviousWindow(context, store, log);
  await inspectPreviousWindow(context, store, log);
  expect(ports.warn).toHaveBeenCalledTimes(1);
  expect(ports.open.mock.calls).toEqual([["original", {column: 2}]]);
  expect(await store.recovery(key)).toHaveLength(1);
  expect(await store.recovery(workspaceKey("home", context.logUri.fsPath))).toEqual([]);
});
it.each([
  {turnId: "new-turn", running: false, outcome: "interrupted"},
  {turnId: "old-turn", running: true, outcome: "active"},
  {turnId: "old-turn", running: false, outcome: "completed"},
  {turnId: "old-turn", running: false, outcome: "stopped"},
  {turnId: "old-turn", running: undefined, outcome: "unknown"},
])("已有后续轮次、运行中、已结束或状态未知时不打扰用户 %j", async state => {
  await save("window1");
  ports.state.mockResolvedValue(state);
  await inspectPreviousWindow(context, store, log);
  expect(ports.warn).not.toHaveBeenCalled();
  expect(ports.open).not.toHaveBeenCalled();
});
it("上次两个窗口都出现过同一编辑页时不认领任何一个", async () => {
  await save("window1");
  await save("window2");
  await inspectPreviousWindow(context, store, log);
  expect(ports.state).not.toHaveBeenCalled();
  expect(ports.warn).not.toHaveBeenCalled();
});
it("只检索上次应用启动；不翻出更旧的待处理记录", async () => {
  await save("window1", "original", "20261124T190000");
  await save("window1", "unrelated");
  await inspectPreviousWindow(context, store, log);
  expect(ports.state).not.toHaveBeenCalled();
});
