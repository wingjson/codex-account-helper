import { it, expect, vi } from "vitest";
import { createRequire } from "node:module";
const bridge = createRequire(import.meta.url)("../media/official-bridge.cjs");
it("只读原生页面存在/可见状态，不探测渲染器、不打开页面", async () => {
  let command: (request: { action: string }) => Promise<unknown> = async () =>
    undefined;
  const side = { visible: false, webview: {} };
  const provider = {
    sidebarViews: [side],
    editorPanels: new Map<object, object>(),
    handleMessage() {},
    postMessageToWebview: vi.fn(),
  };
  const execute = vi.fn();
  bridge.install(
    provider,
    {
      commands: {
        registerCommand: (_name: string, callback: typeof command) => {
          command = callback;
          return { dispose() {} };
        },
        executeCommand: execute,
      },
    },
    { subscriptions: [] },
  );
  expect(await command({ action: "usage" })).toEqual({
    version: 2,
    inUse: false,
  });
  side.visible = true;
  expect(await command({ action: "usage" })).toEqual({
    version: 2,
    inUse: true,
  });
  side.visible = false;
  provider.editorPanels.set({ visible: false }, {});
  expect(await command({ action: "usage" })).toEqual({
    version: 2,
    inUse: true,
  });
  provider.editorPanels.clear();
  expect(await command({ action: "usage" })).toEqual({
    version: 2,
    inUse: false,
  });
  expect(provider.postMessageToWebview).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
});
