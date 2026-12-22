import { it, expect, vi } from "vitest";
import type * as vscode from "vscode";
const ports = vi.hoisted(() => ({
  listener: undefined as undefined | ((value: unknown) => void),
  html: "",
  updates: vi.fn(),
  move: vi.fn(),
  switchAccount: vi.fn(),
  refreshResets: vi.fn(),
  refreshLogin: vi.fn(),
  exportAccounts: vi.fn(),
  deleteAccount: vi.fn(),
  antigravityCapture: vi.fn(),
  antigravityAdd: vi.fn(),
  antigravitySwitch: vi.fn(),
  useReset: vi.fn(),
  notice: vi.fn(),
  post: vi.fn(async (_value: unknown) => true),
}));
vi.mock("vscode", () => ({
  ViewColumn: { Active: 1 },
  ConfigurationTarget: { Global: 1 },
  Uri: {
    joinPath: (_root: unknown, ...parts: string[]) => ({
      fsPath: parts.join("/"),
    }),
  },
  workspace: {
    getConfiguration: () => ({
      update: ports.updates,
      get: (_key: string, fallback: unknown) => fallback,
    }),
  },
  window: {
    createWebviewPanel: () => ({
      webview: {
        cspSource: "test:",
        asWebviewUri: () => ({ toString: () => "test:" }),
        set html(value: string) {
          ports.html = value;
        },
        onDidReceiveMessage: (listener: (value: unknown) => void) => {
          ports.listener = listener;
        },
        postMessage: ports.post,
      },
      onDidDispose: () => {},
      dispose: () => {},
    }),
    showErrorMessage: vi.fn(),
  },
}));
vi.mock("../src/runtime", () => ({ settings: () => ({}) }));
import { Panel } from "../src/panel";
import type { Runtime } from "../src/runtime";
it("面板中文可读，排序与时间设置传到宿主，拒绝越界时间", async () => {
  const runtime = {
    onChange: () => ({ dispose() {} }),
    notice: ports.notice,
    store: {
      state: async () => ({
        accounts: [
          {
            id: "pro-lite",
            planType: "prolite",
            email: "test@example.invalid",
            enabled: true,
          },
        ],
      }),
      moveAccount: ports.move,
    },
    activeId: async () => "",
    refreshResets: ports.refreshResets,
    refreshLogin: ports.refreshLogin,
    exportAccounts: ports.exportAccounts,
    deleteAccount: ports.deleteAccount,
    antigravity: {view: async () => ({accounts: []}), refresh: ports.antigravityCapture, add: ports.antigravityAdd, switchAccount: ports.antigravitySwitch},
    switchAccount: ports.switchAccount,
    useReset: ports.useReset,
    recovery: { count: async () => 0 },
    message: "就绪",
  } as unknown as Runtime;
  const panel = new Panel(runtime, { fsPath: "test" } as vscode.Uri);
  panel.show();
  expect(ports.html).toContain("轮换队列");
  expect(ports.html).toContain("当前账号额度检查");
  expect(ports.html).toContain("刷新登录");
  expect(ports.html).toContain("导出全部账号");
  expect(ports.html).not.toMatch(/\?{3}/);
  // 直接等待宿主异步处理，确保收到的值通过同一实际handler校验。
  const handle = (
    panel as unknown as { handle: (value: unknown) => Promise<void> }
  ).handle.bind(panel);
  await handle({ type: "move", id: "2", position: 0 });
  expect(ports.post).toHaveBeenCalledWith(
    expect.objectContaining({
      accounts: [
        expect.objectContaining({
          planType: "prolite",
          planLabel: "Pro Lite",
          isPro: true,
        }),
      ],
    }),
  );
  expect(ports.move).toHaveBeenCalledWith("2", 0);
  await handle({ type: "setting", key: "currentRefreshSeconds", value: 30 });
  expect(ports.updates).toHaveBeenCalledWith("currentRefreshSeconds", 30, 1);
  for (const value of [0, 14, 301, 15.5, "30"])
    await expect(
      handle({ type: "setting", key: "currentRefreshSeconds", value }),
    ).rejects.toThrow();
  const selected = "a".repeat(64);
  for (const type of ["delete", "antigravity_delete"]) {
    await expect(handle({type, id: "../invalid"})).rejects.toThrow("标识");
    await handle({type, id: selected, email: "forged", confirmed: true});
  }
  expect(ports.deleteAccount.mock.calls).toEqual([["codex", selected], ["antigravity", selected]]);
  await handle({ type: "switch", id: selected, force: true });
  expect(ports.switchAccount).toHaveBeenLastCalledWith(selected, undefined, true);
  await handle({ type: "switch", id: selected });
  expect(ports.switchAccount).toHaveBeenLastCalledWith(selected);
  await expect(handle({ type: "switch", id: selected, force: "true" })).rejects.toThrow("强制切换标记无效");
  expect(ports.switchAccount).toHaveBeenCalledTimes(2);
  await handle({type:"export"});
  expect(ports.exportAccounts).toHaveBeenCalledTimes(1);
  await handle({type:"antigravity_capture"});
  await handle({type:"antigravity_add"});
  await handle({type:"antigravity_switch",id:selected});
  expect(ports.antigravityCapture).toHaveBeenCalledOnce();
  expect(ports.antigravityAdd).toHaveBeenCalledOnce();
  expect(ports.antigravitySwitch).toHaveBeenCalledWith(selected);
  await expect(handle({type:"antigravity_switch",id:"invalid"})).rejects.toThrow("标识");
  await handle({type:"refresh_login"});expect(ports.refreshLogin).toHaveBeenCalledTimes(1);
  await handle({type:"refresh_resets",id:selected});expect(ports.refreshResets).toHaveBeenCalledWith(selected);
  await handle({type:"use_reset",id:selected,creditId:"chosen-card",confirmed:true});
  expect(ports.useReset).toHaveBeenCalledWith(selected,"chosen-card");
  await expect(handle({type:"use_reset",id:selected,creditId:""})).rejects.toThrow();
  await expect(handle({type:"refresh_resets",id:"bad"})).rejects.toThrow();
  panel.dispose();
});
