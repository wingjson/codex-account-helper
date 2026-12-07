import { it, expect, vi } from "vitest";
import { createRequire } from "node:module";
const bridge = createRequire(import.meta.url)("../media/official-bridge.cjs");

it.each(["editor", "sidebar"])("activates the new %s conversation and closes only the exact old editor", async surface => {
  const source = "aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb";
  const target = "cccccccc-1111-2222-3333-dddddddddddd";
  const other = "eeeeeeee-1111-2222-3333-ffffffffffff";
  let handler!: (request: object) => Promise<unknown>;
  const oldPanel = { viewColumn: 2, active: false, dispose: vi.fn() };
  const otherPanel = { viewColumn: 1, active: false, dispose: vi.fn() };
  const newPanel = { viewColumn: 2, active: surface === "editor", dispose: vi.fn() };
  const side = {};
  const route = new Map<object, string>([[oldPanel, `/local/${source}`], [newPanel, `/local/${target}`], [otherPanel, `/local/${other}`], [side, `/local/${target}`]]);
  const provider = {
    sidebarViews: surface === "sidebar" ? [{ webview: side, visible: true }] : [],
    editorPanels: new Map<object, object>([[oldPanel, {}], [otherPanel, {}], ...(surface === "editor" ? [[newPanel, {}] as [object, object]] : [])]),
    focusedView: { kind: surface === "sidebar" ? "sidebar" : "panel" },
    handleMessage: (_view: object, _message: object) => {},
    getWebviewForPanel: (panel: object) => panel,
    postMessageToWebview: (view: object, message: { requestId: string }) => provider.handleMessage(view, { type: "codex-helper-view-route", requestId: message.requestId, path: route.get(view), composerReady: true }),
  };
  oldPanel.dispose.mockImplementation(() => {provider.editorPanels.delete(oldPanel);});
  bridge.install(provider, { commands: { registerCommand: (_name: string, action: typeof handler) => {handler = action; return {dispose() {}};} } }, { subscriptions: [] });
  expect(await handler({ action: "complete-context-handoff", source, target })).toEqual({ activeTarget: true, sourceClosed: true });
  expect(oldPanel.dispose).toHaveBeenCalledTimes(1);
  expect(otherPanel.dispose).not.toHaveBeenCalled(); expect(newPanel.dispose).not.toHaveBeenCalled();
  expect(await handler({ action: "complete-context-handoff", source, target })).toEqual({ activeTarget: true, sourceClosed: true });
  expect(oldPanel.dispose).toHaveBeenCalledTimes(1);
});

it("switches only sidebars still displaying the exact source without moving focus from the target editor", async () => {
  const source = "aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb", target = "cccccccc-1111-2222-3333-dddddddddddd";
  const sourceRoute = "/local/" + source, targetRoute = "/local/" + target;
  const side = {}, otherSide = {}, editor = { viewColumn: 2, active: true };
  const routes = new Map<object, string>([[side, sourceRoute], [otherSide, "/local/eeeeeeee-1111-2222-3333-ffffffffffff"], [editor, targetRoute]]);
  let handle!: (request: object) => Promise<unknown>;
  let acceptNavigation = false;
  const navigated: object[] = [];
  const provider = {
    sidebarViews: [{ webview: side }, { webview: otherSide }], editorPanels: new Map([[editor, {}]]),
    getWebviewForPanel: (panel: object) => panel, handleMessage: (_view: object, _message: object) => {},
    postMessageToWebview: (view: object, msg: { type: string; path?: string; requestId?: string }) => {
      if (msg.type === "navigate-to-route") {
        navigated.push(view);
        if (acceptNavigation) routes.set(view, msg.path!);
      } else {
        provider.handleMessage(view, { type: "codex-helper-view-route", requestId: msg.requestId, path: routes.get(view), composerReady: true });
      }
    },
  };
  bridge.install(provider, { commands: { registerCommand: (_: string, fn: typeof handle) => { handle = fn; return {dispose() {}}; } } }, { subscriptions: [] });
  const request = {action: "complete-context-handoff", source, target};
  await expect(handle(request)).rejects.toThrow(/尚未完成/);
  acceptNavigation = true;
  expect(await handle(request)).toEqual({ activeTarget: true, sourceClosed: true });
  expect(await handle(request)).toEqual({ activeTarget: true, sourceClosed: true });
  expect(navigated).toEqual([side, side]);
  expect(routes.get(otherSide)).toBe("/local/eeeeeeee-1111-2222-3333-ffffffffffff");
});

it.each(["inactive", "not-ready"])("keeps the old editor when the new page is %s", async reason => {
  const source = "aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb", target = "cccccccc-1111-2222-3333-dddddddddddd";
  let handler!: (request: object) => Promise<unknown>;
  const oldPanel = { active: false, viewColumn: 1, dispose: vi.fn() };
  const newPanel = { active: reason !== "inactive", viewColumn: 1, dispose: vi.fn() };
  const provider = { sidebarViews: [], editorPanels: new Map([[oldPanel, {}], [newPanel, {}]]),
    handleMessage: (_view: object, _message: object) => {}, getWebviewForPanel: (panel: object) => panel,
    postMessageToWebview: (view: object, message: { requestId: string }) => provider.handleMessage(view, { type: "codex-helper-view-route", requestId: message.requestId,
      path: `/local/${view === oldPanel ? source : target}`, composerReady: reason !== "not-ready" }),
  };
  bridge.install(provider, { commands: { registerCommand: (_name: string, action: typeof handler) => {handler = action; return {dispose() {}};} } }, { subscriptions: [] });
  await expect(handler({ action: "complete-context-handoff", source, target })).rejects.toThrow("保留旧对话标签");
  expect(oldPanel.dispose).not.toHaveBeenCalled();
});
it("两个尚未加载的原任务用官方初始会话标识保存身份，不冒充输入框就绪", async () => {
  vi.useFakeTimers();
  const first = "aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb";
  const second = "cccccccc-1111-2222-3333-dddddddddddd";
  const side = {};
  const panels = [{ viewColumn: 1, active: false }, { viewColumn: 1, active: false }];
  const metadata = [{ ready: false, initialRoute: `/local/${first}` }, { ready: false, initialRoute: `/local/${second}` }];
  const subscriptions: { dispose(): void }[] = [];
  let snapshot: (request: { action: string }) => Promise<{ views: { path?: string; composerReady?: boolean }[] }>;
  const provider = {
    sidebarViews: [{ webview: side }],
    editorPanels: new Map(panels.map((panel, index) => [panel, metadata[index]!])),
    handleMessage: (_view: object, _message: object) => {},
    getWebviewForPanel: (panel: object) => panel,
    postMessageToWebview: (view: object, message: { requestId: string }) => {
      if (view === side) provider.handleMessage(view, { type: "codex-helper-view-route", requestId: message.requestId, path: "/", composerReady: true });
    },
  };
  bridge.install(provider, { commands: { registerCommand: (_name: string, action: typeof snapshot) => { snapshot = action; return { dispose() {} }; } } }, { subscriptions });
  try {
    const work = snapshot!({ action: "snapshot" });
    await vi.advanceTimersByTimeAsync(1600);
    expect((await work).views).toEqual([
      { surface: "sidebar", column: 0, active: false, path: "/", visible: false, composerReady: true },
      { surface: "editor", column: 1, active: false, path: `/local/${first}`, composerReady: false },
      { surface: "editor", column: 1, active: false, path: `/local/${second}`, composerReady: false },
    ]);
    // 探测期间已变为 ready 的页面不能继续使用旧初始地址。
    const next = snapshot!({ action: "snapshot" });
    metadata[0]!.ready = true;
    metadata[1]!.initialRoute = "/extension/panel/new";
    await vi.advanceTimersByTimeAsync(1600);
    expect((await next).views.slice(1).every(view => view.path === undefined)).toBe(true);
    metadata[0]!.ready = false;
    metadata[1]!.initialRoute = `/local/${second}`;
    const closing = snapshot!({ action: "snapshot" });
    subscriptions.at(-1)!.dispose();
    expect((await closing).views.slice(1).every(view => view.path === undefined)).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});
it("分别采集可见和隐藏侧边栏及多个编辑器的实际路由、分栏和新鲜就绪状态", async () => {
  const side = {};
  const hidden = {};
  const first = {};
  const second = {};
  const panelA = { viewColumn: 1, active: false };
  const panelB = { viewColumn: 3, active: true };
  const routes = new Map([
    [side, { path: "/first-run", visible: true, composerReady: false }],
    [hidden, { path: "/", visible: false, composerReady: false }],
    [first, { path: "/local/aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb", visible: true, composerReady: true }],
    [second, { path: "/local/cccccccc-1111-2222-3333-dddddddddddd", visible: true, composerReady: true }],
  ]);
  let snapshot: (request: { action: string }) => Promise<unknown> = async () => undefined;
  const provider = {
    sidebarViews: [{ webview: side, visible: true }, { webview: hidden, visible: false }],
    editorPanels: new Map([[panelA, {}], [panelB, {}]]),
    focusedView: { kind: "panel", panel: panelB },
    handleMessage: (_view: object, _message: object) => {},
    getWebviewForPanel: (panel: object) => panel === panelA ? first : second,
    postMessageToWebview: (view: object, message: { requestId: string }) => {
      provider.handleMessage(view, { type: "codex-helper-view-route", requestId: message.requestId, shellReady: true, ...routes.get(view) });
    },
  };
  bridge.install(provider, { commands: { registerCommand: (_name: string, action: typeof snapshot) => { snapshot = action; return { dispose() {} }; } } }, { subscriptions: [] });
  expect(await snapshot({ action: "snapshot" })).toEqual({
    version: 2,
    views: [
      { surface: "sidebar", column: 0, active: false, path: "/first-run", visible: true, composerReady: false },
      { surface: "sidebar", column: 0, active: false, path: "/", visible: false, composerReady: false },
      { surface: "editor", column: 1, active: false, path: "/local/aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb", visible: true, composerReady: true },
      { surface: "editor", column: 3, active: true, path: "/local/cccccccc-1111-2222-3333-dddddddddddd", visible: true, composerReady: true },
    ],
  });
  routes.set(second, { path: "/first-run", visible: true, composerReady: false });
  expect(await snapshot({ action: "snapshot" })).toMatchObject({ views: [ {}, {}, {}, { path: "/first-run", composerReady: false } ] });
});

it("页面不回应新探测时不返回旧路由，防止把尚未加载的页面当成已确认", async () => {
  vi.useFakeTimers();
  let handler: (request: {
    action: string;
  }) => Promise<{ views: { path?: string }[] }>;
  let responds = true;
  const view = {};
  const provider = {
    sidebarViews: [{ webview: view }],
    editorPanels: new Map(),
    focusedView: { kind: "sidebar" },
    handleMessage: (_view: object, _message: object) => {},
    postMessageToWebview: (v: object, message: { requestId: string }) => {
      if (responds)
        provider.handleMessage(v, {
          type: "codex-helper-view-route",
          path: "/local/aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb",
          requestId: message.requestId,
          visible: true,
        });
    },
  };
  bridge.install(
    provider,
    {
      commands: {
        registerCommand: (_name: string, action: typeof handler) => {
          handler = action;
          return { dispose() {} };
        },
      },
    },
    { subscriptions: [] },
  );
  try {
    expect((await handler!({ action: "snapshot" })).views[0]?.path).toContain(
      "/local/",
    );
    responds = false;
    const next = handler!({ action: "snapshot" });
    await vi.advanceTimersByTimeAsync(1600);
    expect((await next).views[0]?.path).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

it("原编辑器存在时直接定位并显式放回指定分栏，不关闭页面", async () => {
  let handler: (request: {
    action: string;
    id: string;
    column: number;
  }) => Promise<boolean>;
  const panel = { viewColumn: 1, reveal: vi.fn() };
  const id = "aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb";
  const view = {};
  const provider = {
    sidebarViews: [],
    editorPanels: new Map([[panel, { initialRoute: `/local/${id}` }]]),
    handleMessage: (_v: object, _m: object) => {},
    getWebviewForPanel: () => view,
    postMessageToWebview: (v: object, m: { requestId: string }) =>
      provider.handleMessage(v, {
        type: "codex-helper-view-route",
        path: `/local/${id}`,
        requestId: m.requestId,
      }),
    sendMessageToPanel: vi.fn(),
  };
  bridge.install(
    provider,
    {
      commands: {
        registerCommand: (_name: string, fn: typeof handler) => {
          handler = fn;
          return { dispose() {} };
        },
      },
    },
    { subscriptions: [] },
  );
  expect(await handler!({ action: "editor", id, column: 2 })).toBe(true);
  expect(panel.reveal).toHaveBeenCalledWith(2, false);
  expect(provider.sendMessageToPanel).toHaveBeenCalledWith(panel, {
    type: "navigate-to-route",
    path: `/local/${id}`,
  });
});
it("从新建页进入原任务后按实际路由复用编辑器，不按初始路由另开标签", async () => {
  let handler: (request: {
    action: string;
    id?: string;
    column?: number;
  }) => Promise<unknown>;
  const id = "aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb";
  const panel = { viewColumn: 2, reveal: vi.fn() };
  const view = {};
  const provider = {
    sidebarViews: [],
    editorPanels: new Map([[panel, { initialRoute: "/extension/panel/new" }]]),
    handleMessage: (_view: object, _message: object) => {},
    getWebviewForPanel: () => view,
    postMessageToWebview: (target: object, message: { requestId: string }) =>
      provider.handleMessage(target, {
        type: "codex-helper-view-route",
        path: `/local/${id}`,
        requestId: message.requestId,
      }),
    sendMessageToPanel: vi.fn(),
  };
  bridge.install(
    provider,
    {
      commands: {
        registerCommand: (_name: string, fn: typeof handler) => {
          handler = fn;
          return { dispose() {} };
        },
      },
    },
    { subscriptions: [] },
  );
  await handler!({ action: "snapshot" });
  expect(await handler!({ action: "editor", id, column: 2 })).toBe(true);
  expect(panel.reveal).toHaveBeenCalledWith(2, false);
});

it("重载初期原 UUID 面板尚未回应时仍可排队导航，避免另开标签", async () => {
  vi.useFakeTimers();
  let handler: (request: {
    action: string;
    id: string;
    column: number;
  }) => Promise<boolean>;
  const id = "aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb";
  const panel = { viewColumn: 1, reveal: vi.fn() };
  const view = {};
  const provider = {
    sidebarViews: [],
    editorPanels: new Map([[panel, { initialRoute: `/local/${id}` }]]),
    handleMessage: vi.fn(),
    getWebviewForPanel: () => view,
    postMessageToWebview: vi.fn(),
    sendMessageToPanel: vi.fn(),
  };
  bridge.install(
    provider,
    {
      commands: {
        registerCommand: (_name: string, fn: typeof handler) => {
          handler = fn;
          return { dispose() {} };
        },
      },
    },
    { subscriptions: [] },
  );
  try {
    const result = handler!({ action: "editor", id, column: 2 });
    await vi.advanceTimersByTimeAsync(1600);
    expect(await result).toBe(true);
    expect(panel.reveal).toHaveBeenCalledWith(2, false);
  } finally {
    vi.useRealTimers();
  }
});

it("面板已确认进入其它任务时不复用过期初始路由", async () => {
  let handler: (request: {
    action: string;
    id: string;
    column: number;
  }) => Promise<boolean>;
  const id = "aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb";
  const panel = { viewColumn: 1, reveal: vi.fn() };
  const view = {};
  const provider = {
    sidebarViews: [],
    editorPanels: new Map([[panel, { initialRoute: `/local/${id}` }]]),
    handleMessage: (_v: object, _m: object) => {},
    getWebviewForPanel: () => view,
    postMessageToWebview: (v: object, m: { requestId: string }) =>
      provider.handleMessage(v, {
        type: "codex-helper-view-route",
        path: "/local/cccccccc-1111-2222-3333-dddddddddddd",
        requestId: m.requestId,
      }),
    sendMessageToPanel: vi.fn(),
  };
  bridge.install(
    provider,
    {
      commands: {
        registerCommand: (_name: string, fn: typeof handler) => {
          handler = fn;
          return { dispose() {} };
        },
      },
    },
    { subscriptions: [] },
  );
  expect(await handler!({ action: "editor", id, column: 2 })).toBe(false);
  expect(panel.reveal).not.toHaveBeenCalled();
});

it("官方异步解析页面期间关闭标签，不遗留不可回应的幽灵面板", async () => {
  let dispose = () => {};
  let finish = () => {};
  const panel = {
    onDidDispose: (fn: () => void) => {
      dispose = fn;
      return { dispose() {} };
    },
  };
  const provider = {
    editorPanels: new Map(),
    handleMessage: vi.fn(),
    resolveCustomEditor: async (_document: object, p: object) => {
      await new Promise<void>((r) => {
        finish = r;
      });
      provider.editorPanels.set(p, { initialRoute: "/local/test" });
    },
    removePanel: (p: object) => provider.editorPanels.delete(p),
  };
  bridge.install(
    provider,
    { commands: { registerCommand: () => ({ dispose() {} }) } },
    { subscriptions: [] },
  );
  const resolving = provider.resolveCustomEditor({}, panel);
  dispose();
  finish();
  await resolving;
  expect(provider.editorPanels.size).toBe(0);
});

it("侧边栏启动路由已存在但界面未挂载时不提前导航，等引导或首页可见后再进入原任务", async () => {
  vi.useFakeTimers();
  let handler: (r: { action: string; id: string }) => Promise<boolean>;
  let mounted = false;
  const view = {};
  const navigate = vi.fn();
  const provider = {
    sidebarViews: [{ webview: view, visible: true }],
    editorPanels: new Map(),
    handleMessage: (_v: object, _m: object) => {},
    navigateToRoute: vi.fn(),
    postMessageToWebview: (
      v: object,
      m: { type: string; requestId?: string },
    ) => {
      if (m.type === "navigate-to-route") {
        navigate();
        return;
      }
      provider.handleMessage(v, {
        type: "codex-helper-view-route",
        path: mounted ? "/first-run" : "/",
        requestId: m.requestId,
        shellReady: mounted,
      });
    },
  };
  bridge.install(
    provider,
    {
      commands: {
        executeCommand: async () => {},
        registerCommand: (_n: string, fn: typeof handler) => {
          handler = fn;
          return { dispose() {} };
        },
      },
    },
    { subscriptions: [] },
  );
  try {
    const work = handler!({
      action: "sidebar",
      id: "aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb",
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(navigate).not.toHaveBeenCalled();
    mounted = true;
    await vi.advanceTimersByTimeAsync(400);
    expect(await work).toBe(true);
    expect(navigate).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it("does not register an adaptive bridge when the provider lacks required methods", () => {
  const registerCommand = vi.fn();
  const provider = { sidebarViews: new Set(), editorPanels: new Map(), handleMessage: vi.fn() };
  const original = provider.handleMessage;
  bridge.install(provider, { commands: { registerCommand } }, { subscriptions: [] }, true);
  expect(registerCommand).not.toHaveBeenCalled();
  expect(provider.handleMessage).toBe(original);
});
