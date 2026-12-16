import { it, expect, vi } from "vitest";
import type * as vscode from "vscode";
const ports = vi.hoisted(() => ({
  changed: () => {},
  hourly: 67,
  bar: { text: "", tooltip: "", name: "", command: "", show: vi.fn() },
  create: vi.fn(),
  commands: new Map<string, () => unknown>(),
  pick: vi.fn(), recent: vi.fn(), openHistory: vi.fn(), setContext: vi.fn(),
  refreshRegistration: vi.fn().mockResolvedValue(true),
}));
vi.mock("vscode", () => ({
  StatusBarAlignment: { Right: 2, Left: 1 },
  window: { createStatusBarItem: ports.create, createOutputChannel: () => ({info: vi.fn(), warn: vi.fn(), dispose() {}}),
    showQuickPick: ports.pick, tabGroups: { activeTabGroup: { viewColumn: 2 } } },
  commands: {
    executeCommand: ports.setContext,
    registerCommand: (key: string, fn: () => unknown) => {
      ports.commands.set(key, fn);
      return { dispose() {} };
    },
  },
}));
vi.mock("../src/sessions", () => ({ recentSessions: ports.recent, openHistoryEditor: ports.openHistory }));
vi.mock("../src/runtime", () => ({
  Runtime: class {
    message = "准备就绪";
    notice = vi.fn();
    store = {
      state: async () => ({
        accounts: [
          {
            id: "2",
            email: "test@example.invalid",
            enabled: true,
            quota: { hourly: ports.hourly, weekly: 73, checkedAt: Date.now() },
          },
        ],
      }),
    };
    activeId = async () => "2";
    onChange = (fn: () => void) => {
      ports.changed = fn;
      return { dispose() {} };
    };
    start = async () => {};
    dispose() {}
  },
}));
vi.mock("../src/panel", () => ({
  Panel: class {
    show() {}
    dispose() {}
  },
}));
vi.mock("../src/agents/bootstrap", () => ({ createAgents: () => ({ client: { dispose() {} }, panel: {}, refreshRegistration: ports.refreshRegistration }) }));
const updates = vi.hoisted(() => ({ ready: Promise.resolve(), check: vi.fn(), dispose: vi.fn() }));
const watchUpdates = vi.hoisted(() => vi.fn());
vi.mock("../src/officialUpdates", () => ({ watchOfficialUpdates: watchUpdates }));
vi.mock("../src/services/codexNativeSessionStatus", () => ({
  disposeNativeCodexSessionStatus: vi.fn(),
}));
import { activate } from "../src/extension";
it("状态栏在右侧显示当前额度，点击命令指向管理面板，刷新事件更新数值", async () => {
  ports.create.mockReturnValue(ports.bar);
  watchUpdates.mockReturnValue(updates);
  await activate({
    extensionUri: {fsPath:'C:/fixture-extension'},
    globalStorageUri:{fsPath:'C:/fixture-private'},
    workspaceState:{get:()=>'',update:async()=>{}},
    globalState:{get:()=>[],update:async()=>{}},
    subscriptions: [],
  } as unknown as vscode.ExtensionContext);
  expect(ports.create).toHaveBeenCalledWith(2, 100);
  expect(ports.bar.text).toBe("$(pulse) 套餐待识别 · 5h 67% · 周 73%");
  expect(ports.bar.command).toBe("codexAccountHelper.open");
  expect(ports.refreshRegistration).toHaveBeenCalledOnce();
  expect(ports.commands.has(ports.bar.command)).toBe(true);
  expect(watchUpdates).toHaveBeenCalledWith("C:/fixture-extension", expect.any(Function));
  ports.recent.mockResolvedValue([{ id: "picked", title: "历史任务", description: "15m · 2026-01-09 10:30:00" }]);
  ports.pick.mockResolvedValueOnce(undefined).mockResolvedValueOnce({ id: "picked" });
  await ports.commands.get("codexAccountHelper.history")?.();
  expect(ports.recent).toHaveBeenCalledWith("all");
  expect(ports.pick).toHaveBeenCalledWith(
    [{ id: "picked", label: "历史任务", description: "15m · 2026-01-09 10:30:00" }],
    expect.objectContaining({ matchOnDescription: true }),
  );
  expect(ports.openHistory).not.toHaveBeenCalled();
  await ports.commands.get("codexAccountHelper.history")?.();
  expect(ports.openHistory).toHaveBeenCalledWith("picked", 2);
  await ports.commands.get("codexAccountHelper.installBridge")?.();
  expect(updates.check).toHaveBeenCalledOnce();
  ports.hourly = 23;
  ports.changed();
  await vi.waitFor(() => expect(ports.bar.text).toContain("5h 23%"));
  expect(ports.bar.tooltip).toContain("test@example.invalid");
});
