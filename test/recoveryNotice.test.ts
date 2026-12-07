import { beforeEach, it, expect, vi } from "vitest";
import type * as vscode from "vscode";
vi.mock("../src/cockpitCredentials", () => ({ CockpitCredentials: class { load = () => Promise.resolve(undefined); } }));
vi.mock("vscode", () => ({
  commands: { executeCommand: vi.fn(async () => {}) },
  EventEmitter: class {
    event = () => ({ dispose() {} });
    fire() {}
    dispose() {}
  },
  workspace: {
    getConfiguration: () => ({ get: (_key: string, value: unknown) => value }),
    workspaceFolders: [],
  },
}));
import { Runtime } from "../src/runtime";
import { WindowViews } from "../src/views";
beforeEach(() => {
  vi.spyOn(WindowViews.prototype, "inUse").mockResolvedValue(true);
});
it("恢复失败原因不被随后的额度刷新提示覆盖", async () => {
  const runtime = new Runtime({
    globalStorageUri: { fsPath: "C:/test-helper" },
    logUri: { fsPath: "C:/logs/window1/exthost/helper" },
  } as unknown as vscode.ExtensionContext);
  vi.spyOn(runtime.views, "restore").mockRejectedValue(
    new Error("侧边栏原会话未打开"),
  );
  const readyTasks = vi.spyOn(runtime.recovery, "restore").mockResolvedValue(2);
  try {
    await expect(runtime.restoreTasks(true)).rejects.toThrow(
      "侧边栏原会话未打开",
    );
    runtime.notice("额度已更新");
    expect(runtime.message).toBe("侧边栏原会话未打开");
    expect(readyTasks).toHaveBeenCalledOnce();
  } finally {
    runtime.dispose();
  }
});

it("启动恢复期间再次点击恢复合并为同一次操作，避免同时关闭和重建页面", async () => {
  const runtime = new Runtime({
    globalStorageUri: { fsPath: "C:/test-helper" },
    logUri: { fsPath: "C:/logs/window1/exthost/helper" },
  } as unknown as vscode.ExtensionContext);
  let release: (count: number) => void = () => {};
  const pages = vi.spyOn(runtime.views, "restore").mockImplementation(
    () =>
      new Promise<number>((resolve) => {
        release = resolve;
      }),
  );
  const tasks = vi.spyOn(runtime.recovery, "restore").mockResolvedValue(0);
  try {
    const first = runtime.restoreTasks();
    const second = runtime.restoreTasks(true);
    expect(pages).toHaveBeenCalledTimes(1);
    release(3);
    await Promise.all([first, second]);
    expect(tasks).toHaveBeenCalledTimes(1);
  } finally {
    runtime.dispose();
  }
});

it("恢复仍在进行时请求再次重载，必须等待原恢复完成再保存重载快照", async () => {
  const runtime = new Runtime({
    globalStorageUri: { fsPath: "C:/test-helper" },
    logUri: { fsPath: "C:/logs/window1/exthost/helper" },
  } as unknown as vscode.ExtensionContext);
  let release: (count: number) => void = () => {};
  vi.spyOn(runtime.views, "restore").mockImplementation(
    () =>
      new Promise<number>((resolve) => {
        release = resolve;
      }),
  );
  vi.spyOn(runtime.recovery, "restore").mockResolvedValue(0);
  const capture = vi.spyOn(runtime.views, "capture").mockResolvedValue();
  vi.spyOn(runtime.recovery, "prepareReload").mockResolvedValue();
  try {
    const initial = runtime.restoreTasks();
    const reload = runtime.reload();
    await Promise.resolve();
    expect(capture).not.toHaveBeenCalled();
    release(3);
    await Promise.all([initial, reload]);
    expect(capture).toHaveBeenCalledOnce();
  } finally {
    release(3);
    runtime.dispose();
  }
});

it("先请求重载再点击恢复时拒绝新恢复，避免反向调用重入", async () => {
  const runtime = new Runtime({
    globalStorageUri: { fsPath: "C:/test-helper" },
    logUri: { fsPath: "C:/logs/window1/exthost/helper" },
  } as unknown as vscode.ExtensionContext);
  const restore = vi.spyOn(runtime.views, "restore").mockResolvedValue(3);
  vi.spyOn(runtime.recovery, "restore").mockResolvedValue(0);
  vi.spyOn(runtime.views, "capture").mockResolvedValue();
  vi.spyOn(runtime.recovery, "prepareReload").mockResolvedValue();
  try {
    const reload = runtime.reload();
    await expect(runtime.restoreTasks(true)).rejects.toThrow(/切号|重载/);
    await reload;
    expect(restore).not.toHaveBeenCalled();
  } finally {
    runtime.dispose();
  }
});

it("后台继续等待未提交的恢复项，成功后清除失败提示且不再次打开页面", async () => {
  const runtime = new Runtime({globalStorageUri: {fsPath: "C:/test-helper"},
    logUri: {fsPath: "C:/logs/window1/exthost/helper"}} as unknown as vscode.ExtensionContext);
  const pages = vi.spyOn(runtime.views, "restore").mockResolvedValue(1);
  vi.spyOn(runtime.views, "hasPendingRestore").mockResolvedValue(false);
  vi.spyOn(runtime.views, "capture").mockResolvedValue();
  let pending = true;
  vi.spyOn(runtime.recovery, "retryable").mockImplementation(async () => pending);
  vi.spyOn(runtime.recovery, "capture").mockResolvedValue(undefined);
  const tasks = vi.spyOn(runtime.recovery, "restore").mockRejectedValueOnce(new Error("原会话仍在加载，记录已保留"))
    .mockImplementation(async () => {pending = false; return 1;});
  vi.spyOn(runtime.store, "state").mockResolvedValue({accounts: []});
  vi.spyOn(runtime, "activeId").mockResolvedValue("");
  try {
    await expect(runtime.restoreTasks()).rejects.toThrow(/仍在加载/);
    runtime.notice("额度已更新");
    expect(runtime.message).toContain("仍在加载");
    Object.assign(runtime, {initializing: false, handoffCheck: Promise.resolve(), lastAll: Date.now(), lastCurrent: Date.now(), lastAuthCheck: Date.now()});
    await (runtime as unknown as {tick(): Promise<void>}).tick();
    expect(tasks).toHaveBeenCalledTimes(2);
    expect(pages).toHaveBeenCalledTimes(1);
    expect(runtime.message).toContain("继续 1 个");
    expect(runtime.message).not.toContain("仍在加载");
  } finally {runtime.dispose();}
});
