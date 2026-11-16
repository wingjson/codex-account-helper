import { beforeEach, it, expect, vi } from "vitest";
const ports = vi.hoisted(() => ({
  tabs: [] as { tabs: { input: { viewType: string } }[] }[],
  commands: [] as string[],
  result: { version: 2, inUse: false } as unknown,
  execute: vi.fn(),
}));
vi.mock("vscode", () => ({
  commands: {
    getCommands: async () => ports.commands,
    executeCommand: ports.execute,
  },
  window: {
    tabGroups: {
      get all() {
        return ports.tabs;
      },
    },
  },
}));
import { WindowViews } from "../src/views";
beforeEach(() => {
  ports.tabs = [];
  ports.commands = [];
  ports.result = { version: 2, inUse: false };
  ports.execute.mockReset().mockImplementation(async () => ports.result);
});
const views = () =>
  new WindowViews(
    {
      views: async () => ({ pending: false, items: [] }),
      saveViews: async () => {},
    },
    "test",
  );
it("未启动Codex桥接的普通窗口不激活或打开Codex", async () => {
  expect(await views().inUse()).toBe(false);
  expect(ports.execute).not.toHaveBeenCalled();
});
it("Codex后台编辑器标签也参与，账号助手/Claude标签不参与", async () => {
  ports.tabs = [
    {
      tabs: [
        { input: { viewType: "codexAccountHelper.panel" } },
        { input: { viewType: "claude" } },
      ],
    },
  ];
  expect(await views().inUse()).toBe(false);
  ports.tabs[0]!.tabs.push({
    input: { viewType: "chatgpt.conversationEditor" },
  });
  expect(await views().inUse()).toBe(true);
  expect(ports.execute).not.toHaveBeenCalled();
});
it("只读取侧边栏可见状态，隐藏缓存的侧边栏不让窗口参与", async () => {
  ports.commands = ["codexAccountHelper.bridge"];
  expect(await views().inUse()).toBe(false);
  ports.result = { version: 2, inUse: true };
  expect(await views().inUse()).toBe(true);
  expect(ports.execute).toHaveBeenCalledWith("codexAccountHelper.bridge", {
    action: "usage",
  });
});
it("适配错误不能伪装成已确认的使用或未使用", async () => {
  ports.commands = ["codexAccountHelper.bridge"];
  ports.result = { version: 2 };
  await expect(views().inUse()).rejects.toThrow("使用状态适配未就绪");
});
