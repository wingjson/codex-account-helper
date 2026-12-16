import { it, expect, vi } from "vitest";
const ports = vi.hoisted(() => ({
  open: vi.fn(),
  tabs: [] as unknown[],
  recent: vi.fn(),
  quickPick: vi.fn(),
  sidebar: vi.fn(),
  snapshot: vi.fn(),
  close: vi.fn(async () => true),
  command: vi.fn(),
}));
vi.mock("vscode", () => ({
  commands: { executeCommand: ports.command },
  window: {
    tabGroups: {
      close: ports.close,
      get all() {
        return ports.tabs;
      },
    },
    showQuickPick: ports.quickPick,
  },
}));
vi.mock("../src/sessions", () => ({
  openSession: ports.open,
  recentSessions: ports.recent,
  readSessionState: async () => ({ running: false }),
}));
vi.mock("../src/bridge", () => ({
  sidebarSession: ports.sidebar,
  bridgeViews: ports.snapshot,
}));
import { WindowViews } from "../src/views";
import type { ViewSnapshot } from "../src/models";

it("强制快照合并旧记录和已识别的新页面，跳过尚未加载的页面而不丢原任务", async () => {
  const old = { surface: "sidebar" as const, id: "aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb", column: 0, active: false };
  const current = { surface: "editor" as const, id: "11111111-2222-3333-4444-555555555555", column: 2, active: true };
  let state: ViewSnapshot = { pending: true, items: [old] };
  ports.snapshot.mockResolvedValue([{surface:'sidebar',column:0,active:false}, {...current,path:`/local/${current.id}`}]);
  const views = new WindowViews({views:async()=>state,saveViews:async(_key,value)=>{state=value;}},'force');
  await views.capture(true, true); await views.capture(true, true);
  expect(state).toEqual({pending:true,items:[old,current]});
});

it("强制快照在页面桥接不可用时完整保留已保存的对话", async () => {
  const saved: ViewSnapshot = {pending:true,items:[{surface:'editor',id:'saved',column:1,active:true}]}; let state=saved;
  ports.snapshot.mockRejectedValueOnce(new Error('bridge unavailable'));
  const views = new WindowViews({views:async()=>state,saveViews:async(_key,value)=>{state=value;}},'force');
  await views.capture(true, true); expect(state).toEqual(saved);
});

it("强制快照不会吞掉原记录的读取和保存失败",async()=>{
  const views=new WindowViews({views:async()=>{throw new Error('saved read denied');},saveViews:async()=>{}},'force');
  await expect(views.capture(true,true)).rejects.toThrow('saved read denied');
  ports.snapshot.mockResolvedValue([]);
  const failedSave=new WindowViews({views:async()=>({pending:true,items:[]}),saveViews:async()=>{throw new Error('saved write denied');}},'force');
  await expect(failedSave.capture(true,true)).rejects.toThrow('saved write denied');
});

it.each([false, true])(
  "取消本轮重载只撤销本轮pending，保留原历史状态 %s",
  async (priorPending) => {
    const id = "aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb";
    ports.snapshot.mockResolvedValue([
      { surface: "editor", path: `/local/${id}`, column: 1, active: true },
    ]);
    let state: ViewSnapshot = {
      pending: priorPending,
      items: [{ surface: "editor", id, column: 1, active: true }],
    };
    const views = new WindowViews(
      {
        views: async () => state,
        saveViews: async (_key, value) => {
          state = value;
        },
      },
      "cancel-window",
    );
    await views.capture(true);
    await views.capture(true);
    expect(state.pending).toBe(true);
    await views.cancelReload();
    expect(state.pending).toBe(priorPending);
    expect(state.items).toHaveLength(1);
  },
);

it("已完成任务也恢复原会话和窗口分组，恢复页面不向模型发送继续", async () => {
  const saved: ViewSnapshot = {
    pending: true,
    items: [
      { surface: "editor", id: "one", column: 1, active: false },
      { surface: "editor", id: "two", column: 2, active: true },
    ],
  };
  let state = saved;
  const views = new WindowViews(
    {
      views: async () => state,
      saveViews: async (_key, value) => {
        state = value;
      },
    },
    "window-a",
  );
  await views.restore();
  expect(ports.open.mock.calls.map((c) => [c[0], c[1]?.column])).toEqual([
    ["one", 1],
    ["two", 2],
  ]);
  expect(state.pending).toBe(false);
});
it("每个窗口只记录实际打开的会话，忽略新会话引导入口", async () => {
  ports.snapshot.mockResolvedValue([
    {
      surface: "editor",
      path: "/local/11111111-2222-3333-4444-555555555555",
      column: 2,
      active: true,
    },
    {
      surface: "editor",
      path: "/extension/panel/new",
      column: 1,
      active: false,
    },
  ]);
  ports.tabs = [
    {
      isActive: true,
      viewColumn: 2,
      tabs: [
        {
          isActive: true,
          input: {
            viewType: "chatgpt.conversationEditor",
            uri: {
              scheme: "openai-codex",
              authority: "route",
              path: "/local/11111111-2222-3333-4444-555555555555",
            },
          },
        },
        {
          input: {
            viewType: "chatgpt.conversationEditor",
            uri: {
              scheme: "openai-codex",
              authority: "route",
              path: "/extension/panel/new",
            },
          },
        },
      ],
    },
  ];
  let state: ViewSnapshot = { pending: false, items: [] };
  const views = new WindowViews(
    {
      views: async () => state,
      saveViews: async (_key, value) => {
        state = value;
      },
    },
    "window-b",
  );
  await views.capture();
  expect(state.items).toEqual([
    {
      surface: "editor",
      id: "11111111-2222-3333-4444-555555555555",
      column: 2,
      active: true,
    },
  ]);
});
it("无已保存页面时手动恢复允许选择原任务，不静默返回", async () => {
  ports.snapshot.mockResolvedValue([]);
  ports.tabs = [];
  ports.recent.mockResolvedValue([{ id: "chosen", title: "原任务" }]);
  ports.quickPick.mockResolvedValue([{ id: "chosen", label: "原任务" }]);
  let state: ViewSnapshot = { pending: false, items: [] };
  ports.open.mockClear();
  const views = new WindowViews(
    {
      views: async () => state,
      saveViews: async (_key, value) => {
        state = value;
      },
    },
    "window-c",
  );
  expect(await views.restore(true)).toBe(1);
  expect(ports.recent).toHaveBeenCalledWith("workspace", 40);
  expect(ports.open).toHaveBeenCalledWith("chosen", expect.anything());
});

it("侧边栏 A 与编辑区 B 分别恢复，不把 A 另开成编辑区标签", async () => {
  ports.open.mockClear();
  ports.sidebar.mockClear();
  let state: ViewSnapshot = {
    pending: true,
    items: [
      { surface: "sidebar", id: "A", column: 0, active: false },
      { surface: "editor", id: "B", column: 2, active: true },
    ],
  };
  const views = new WindowViews(
    {
      views: async () => state,
      saveViews: async (_key, value) => {
        state = value;
      },
    },
    "one-window",
  );
  await views.restore();
  expect(ports.sidebar).toHaveBeenCalledWith("A");
  expect(ports.open.mock.calls.map((call) => call[0])).toEqual(["B"]);
});
it("准确记录侧边栏实际路由，不通过最近任务猜测 A", async () => {
  ports.snapshot.mockResolvedValue([
    {
      surface: "sidebar",
      path: "/local/aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb",
      column: 0,
      active: false,
    },
    {
      surface: "editor",
      path: "/local/11111111-2222-3333-4444-555555555555",
      column: 2,
      active: true,
    },
  ]);
  let state: ViewSnapshot = { pending: false, items: [] };
  const views = new WindowViews(
    {
      views: async () => state,
      saveViews: async (_key, value) => {
        state = value;
      },
    },
    "one-window",
  );
  await views.capture();
  expect(state.items.map((v) => [v.surface, v.id])).toEqual([
    ["sidebar", "aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb"],
    ["editor", "11111111-2222-3333-4444-555555555555"],
  ]);
});

it("尚未恢复的页面不得被后续不完整快照覆盖", async () => {
  let state: ViewSnapshot = {
    pending: true,
    items: [{ surface: "editor", id: "missing", column: 2, active: true }],
  };
  ports.snapshot.mockResolvedValue([
    {
      surface: "sidebar",
      path: "/local/aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb",
      column: 0,
      active: true,
    },
  ]);
  const views = new WindowViews(
    {
      views: async () => state,
      saveViews: async (_key, value) => {
        state = value;
      },
    },
    "window-pending",
  );
  await expect(views.capture(true)).rejects.toThrow(/未恢复/);
  expect(state.items[0]?.id).toBe("missing");
});

it("首次手动绑定已打开会话时只定位，不关闭现有页面", async () => {
  ports.close.mockClear();
  ports.open.mockClear();
  const id = "aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb";
  ports.tabs = [
    { tabs: [{ input: { viewType: "chatgpt.conversationEditor" } }] },
  ];
  ports.snapshot.mockResolvedValue([
    { surface: "editor", path: `/local/${id}`, column: 1, active: true },
  ]);
  let state: ViewSnapshot = { pending: false, items: [] };
  const views = new WindowViews(
    {
      views: async () => state,
      saveViews: async (_key, value) => {
        state = value;
      },
    },
    "bind",
  );
  expect(await views.restore(true)).toBe(1);
  expect(ports.close).not.toHaveBeenCalled();
  ports.tabs = [];
});
it("重载恢复先批量释放旧 Codex 页面，恢复分栏布局后再打开原任务，不关闭文件标签", async () => {
  ports.open.mockClear();
  ports.close.mockClear();
  ports.command.mockClear();
  const b = { input: { viewType: "chatgpt.conversationEditor" } };
  const c = { input: { viewType: "chatgpt.conversationEditor" } };
  const file = { input: { uri: { scheme: "file" } } };
  ports.tabs = [{ tabs: [b, file] }, { tabs: [c] }];
  const layout = { orientation: 0, groups: [{}, {}] };
  let columns = 2;
  ports.command.mockImplementation(async (name: string) => {
    if (name === "vscode.getEditorLayout") return layout;
    if (name === "vscode.setEditorLayout") columns = 2;
  });
  ports.close.mockImplementation(async () => {
    columns = 1;
    return true;
  });
  ports.open.mockImplementation(
    async (_id: string, options: { column: number }) => {
      expect(options.column).toBeLessThanOrEqual(columns);
    },
  );
  let state: ViewSnapshot = {
    pending: true,
    items: [
      { surface: "editor", id: "B", column: 1, active: false },
      { surface: "editor", id: "C", column: 2, active: true },
    ],
  };
  const views = new WindowViews(
    {
      views: async () => state,
      saveViews: async (_key, value) => {
        state = value;
      },
    },
    "layout",
  );
  await views.restore();
  expect(ports.close).toHaveBeenCalledExactlyOnceWith([b, c], true);
  expect(ports.command).toHaveBeenCalledWith("vscode.setEditorLayout", layout);
  expect(ports.open.mock.calls.map((c) => [c[0], c[1].column])).toEqual([
    ["B", 1],
    ["C", 2],
  ]);
  expect(state.pending).toBe(false);
  ports.tabs = [];
  ports.open.mockReset();
});

it("页面加载失败后自动重试沿用已重建的页面，不反复关闭用户正在查看的标签", async () => {
  ports.close.mockClear();
  ports.tabs = [{tabs: [{input: {viewType: "chatgpt.conversationEditor"}}]}];
  ports.command.mockResolvedValue({orientation: 0, groups: [{}]});
  ports.open.mockRejectedValueOnce(new Error("page still loading")).mockResolvedValue(undefined);
  let state: ViewSnapshot = {pending: true, items: [{surface: "editor", id: "source", column: 1, active: true}]};
  const views = new WindowViews({views: async () => state, saveViews: async (_key, value) => {state = value;}}, "retry-window");
  try {
    await expect(views.restore()).rejects.toThrow(/未打开/);
    expect(state.pending).toBe(true);
    expect(await views.restore()).toBe(1);
    expect(state.pending).toBe(false);
    expect(ports.close).toHaveBeenCalledTimes(1);
  } finally {ports.tabs = []; ports.open.mockReset(); ports.command.mockReset();}
});
