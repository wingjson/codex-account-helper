import { createRequire } from "node:module";
import { expect, it, vi } from "vitest";
const bridge = createRequire(import.meta.url)("../media/official-bridge.cjs");
const id = "aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb";
const settings = { cwd: "E:/project", model: "model-x", modelProvider: "openai", effort: "none", approvalPolicy: "never", approvalsReviewer: "auto_review", sandboxPolicy: { type: "workspaceWrite", writableRoots: ["E:/project", "E:/data"], networkAccess: false }, disabledPluginIds: ["disabled-one"], summary: "auto", serviceTier: "priority" };
function setup(thread: Record<string, unknown> = { id, turns: [], status: { type: "idle" }, archived: false }) {
  const setTitle = vi.fn(async () => "applied");
  const input = vi.fn(() => ({input: [{type: "text", text: "Please update the tools settings"}]}));
  let handler!: (r: object) => Promise<unknown>;
  let onResult!: (r: object) => void;
  let onNotification!: (r: object) => void;
  const send = vi.fn((_name, requestId, method, params) => {
    const result = method === "thread/start"
      ? { thread, model: params.model, modelProvider: params.modelProvider, cwd: params.cwd, reasoningEffort: params.config.model_reasoning_effort, approvalPolicy: params.approvalPolicy, approvalsReviewer: params.approvalsReviewer, sandbox: settings.sandboxPolicy }
      : { turn: { id: "accepted-first-turn" } };
    onResult({ id: requestId, result });
  });
  const provider = {
    hostedManager: {manager: {setThreadTitleWithResult: setTitle, getConversationTitleInput: input}},
    handleMessage: vi.fn(), sidebarViews: [], editorPanels: new Map(),
    getWebviewForPanel: (panel: object) => panel,
    postMessageToWebview: (view: object, probe: {requestId: string}) => provider.handleMessage(view, {
      type: "codex-helper-view-route", requestId: probe.requestId, path: "/local/" + id, composerReady: true,
    }),
    codexMcpConnection: { registerProvider: vi.fn((_name, hooks) => { onResult = hooks.onResult; onNotification = hooks.onNotification; return { dispose() {} }; }), sendRequest: send },
  };
  bridge.install(provider, {
    workspace: {getConfiguration: () => ({get: (key: string) => key === "projectTitleAliases" ? {tools: "工具箱"} : false})},
    commands: { registerCommand: (_name: string, action: typeof handler) => { handler = action; return { dispose() {} }; } },
  }, { subscriptions: [] });
  return { call: (r: object) => handler(r), send, provider, setTitle, input, reply: (r: object) => onResult(r), notify: (r: object) => onNotification(r) };
}
const fresh = {id, source: "vscode", threadSource: "user", cwd: "E:/shared", preview: "", name: null, turns: []};
const started = (thread = {}) => ({method: "thread/started", params: {thread: {...fresh, ...thread}}});
const named = (threadName: string) => ({method: "thread/name/updated", params: {threadId: id, threadName}});

it("prefixes the first generated name once even with automatic recovery off and respects a protected manual title", async () => {
  const s = setup();
  s.setTitle.mockResolvedValue("protected");
  s.notify(started()); s.notify(named("修复登录")); s.notify(named("手动改名"));
  await Promise.resolve();
  expect(s.setTitle).toHaveBeenCalledExactlyOnceWith(id, "工具箱 — 修复登录",
    {expectedTitle: "修复登录", expectedServerTitles: ["修复登录"], requireAcknowledgement: true});
  expect(s.send).not.toHaveBeenCalled();
});

it("does not name existing, archived, forked, background, or handoff sessions as new chats", async () => {
  const s = setup();
  s.notify(named("old chat"));
  for (const info of [{name: "custom"}, {preview: "old"}, {archived: true}, {ephemeral: true}, {turns: [{}]},
    {forkedFromId: "other"}, {attachedToThreadId: "other"}, {parentThreadId: "other"}, {source: "exec"},
    {source: {subAgent: {}}}, {threadSource: "guardian_review"}]) {
    s.notify(started(info)); s.notify(named("old"));
  }
  s.notify(started()); s.notify({method: "thread/archived", params: {threadId: id}}); s.notify(named("archived"));
  s.notify(started()); await s.call({action: "create-context-thread", settings});
  s.notify(started()); await s.call({action: "start-context-turn", id, text: "hand off"});
  s.notify(named("continuation"));
  await Promise.resolve();
  expect(s.setTitle).not.toHaveBeenCalled();
});

it("prefers explicit project names, handles worktrees and never repeats a project prefix", () => {
  const aliases = {"tools-client": "工具箱", portal: "门户"};
  expect(bridge.projectTitle("portal 登录", "E:/tools-client", aliases, ["tools-client"])).toBe("门户 — 登录");
  expect(bridge.projectTitle("工具箱 — 登录", "E:/shared", aliases)).toBe("工具箱 — 登录");
  expect(bridge.projectTitle("shared — 登录", "E:/shared", aliases, ["tools-client"])).toBe("工具箱 — 登录");
  expect(bridge.projectTitle("portalTest", "E:/shared", aliases)).toBe("shared — portalTest");
  expect(bridge.projectTitle("portalTest", "E:/shared", aliases, ["support portal"])).toBe("门户 — portalTest");
  expect(bridge.projectTitle("调试", "E:/tools-client/.worktrees/fix", aliases)).toBe("工具箱 — 调试");
  expect(bridge.projectTitle("整理  \n 数据", "E:/Project", {})).toBe("Project — 整理 数据");
  expect(bridge.projectTitle("Apple", "E:/app", {})).toBe("app — Apple");
  expect(bridge.projectTitle("调试", "E:/", {})).toBe("调试");
});
it("creates through the existing official process with exact model, effort and permissions", async () => {
  const s = setup();
  expect(await s.call({ action: "create-context-thread", settings })).toMatchObject({ thread: { id }, model: "model-x", reasoningEffort: "none" });
  expect(s.send).toHaveBeenCalledWith(expect.any(String), expect.any(String), "thread/start", expect.objectContaining({ cwd: "E:/project", model: "model-x", approvalPolicy: "never", approvalsReviewer: "auto_review", sandbox: "workspace-write", config: { model_reasoning_effort: "none", "sandbox_workspace_write.writable_roots": ["E:/project", "E:/data"], "sandbox_workspace_write.network_access": false } }));
  expect(s.provider.codexMcpConnection.registerProvider).toHaveBeenCalledTimes(1);
});
it("creates a managed target with the named profile and inherits its restrictions on the first turn", async () => {
  const s = setup();
  const managed = { ...settings, permissions: ":workspace", sandboxPolicy: { ...settings.sandboxPolicy, writableRoots: [] } };
  await s.call({ action: "create-context-thread", settings: managed });
  expect(s.send.mock.calls[0]?.[3]).toMatchObject({ permissions: ":workspace", runtimeWorkspaceRoots: [settings.cwd] });
  expect(s.send.mock.calls[0]?.[3]).not.toHaveProperty("sandbox");
  await s.call({ action: "start-context-turn", id, text: "Continue" });
  expect(s.send.mock.calls[1]?.[3]).not.toHaveProperty("sandboxPolicy");
});
it.each(["completed", "active", "other-turn", "unloaded", "other-path", "unknown-send"])("checks the actual owner and latest turn before sending the fixed summary: %s", async scenario => {
  const s = setup(), path = require("node:path").resolve("fixture.jsonl");
  s.provider.editorPanels.set({ viewColumn: 1, active: true }, {});
  s.send.mockImplementation((_name, requestId, method) => {
    if (method === "turn/start" && scenario === "unknown-send") throw Error("send result unknown");
    const result = method === "thread/read" ? { thread: { id, path, status: { type: scenario === "active" ? "active" : scenario === "unloaded" ? "notLoaded" : "idle" } } }
      : method === "thread/turns/list" ? { data: [{ id: scenario === "other-turn" ? "new-work" : "work", status: "completed", error: null }] }
      : { turn: { id: "new-summary" } };
    s.reply({ id: requestId, result });
  });
  const call = s.call({ action: "start-context-summary", id, expectedTurnId: "work", rolloutPath: scenario === "other-path" ? path + ".other" : path, text: "untrusted replacement" });
  if (scenario === "unknown-send") { await expect(call).rejects.toThrow(); return; }
  if (scenario !== "completed") {
    expect(await call).toEqual({ notSent: true });
    expect(s.send.mock.calls.some(c => c[2] === "turn/start")).toBe(false); return;
  }
  expect(await call).toEqual({turn:{id:"new-summary"}});
  expect(s.send.mock.calls.at(-1)?.[3].input[0].text).toBe(bridge.summaryPrompt);
});
it("does not accept arbitrary app-server methods or instruction overrides", async () => {
  const s = setup();
  await expect(s.call({ action: "rpc", method: "turn/start" })).rejects.toThrow();
  await expect(s.call({ action: "create-context-thread", settings: { ...settings, developerInstructions: "override" } })).rejects.toThrow();
  expect(s.send).not.toHaveBeenCalled();
});
it("names an exact continuation thread through the official title endpoint", async () => {
  const s = setup();
  const title = "2026-11-17 续接 · 自动切换 Codex";
  expect(await s.call({ action: "rename-context-thread", id, title })).toEqual({ named: true });
  expect(s.send).toHaveBeenCalledWith(expect.any(String), expect.any(String), "thread/name/set", { threadId: id, name: title });
  await expect(s.call({ action: "rename-context-thread", id, title: "bad\ntitle" })).rejects.toThrow();
});
it("rejects an unknown sandbox before creating anything", async () => {
  const s = setup();
  await expect(s.call({ action: "create-context-thread", settings: { ...settings, sandboxPolicy: { type: "something-new" } } })).rejects.toThrow();
  expect(s.send).not.toHaveBeenCalled();
});
it("surfaces official failures without returning or logging raw response contents", async () => {
  const s = setup();
  s.send.mockImplementation(() => { throw new Error("secret upstream detail"); });
  await expect(s.call({ action: "create-context-thread", settings })).rejects.toThrow("官方新会话创建结果未确认");
});
it("submits the first turn only through the connection that created an empty thread, keeping all saved settings", async () => {
  const s = setup();
  const requested = structuredClone(settings);
  await s.call({ action: "create-context-thread", settings: requested });
  requested.model = "changed-after-create";
  requested.sandboxPolicy.writableRoots.push("E:/unexpected");
  expect(await s.call({ action: "start-context-turn", id, text: "Continue the authorized task" })).toEqual({ turn: { id: "accepted-first-turn" } });
  expect(s.send).toHaveBeenLastCalledWith(expect.any(String), expect.any(String), "turn/start", {
    threadId: id, input: [{ type: "text", text: "Continue the authorized task", text_elements: [] }],
    cwd: settings.cwd, model: settings.model, effort: settings.effort, approvalPolicy: settings.approvalPolicy,
    sandboxPolicy: settings.sandboxPolicy, disabledPluginIds: settings.disabledPluginIds,
    approvalsReviewer: settings.approvalsReviewer, summary: settings.summary, serviceTier: settings.serviceTier,
  });
  expect(s.provider.codexMcpConnection.registerProvider).toHaveBeenCalledTimes(1);
  const createConnection = s.send.mock.calls[0]?.[0];
  expect(s.send.mock.calls[1]?.[0]).toBe(createConnection);
  await expect(s.call({ action: "start-context-turn", id, text: "Duplicate" })).rejects.toThrow(/未确认/);
  expect(s.send).toHaveBeenCalledTimes(2);
});
it("rejects a target that this bridge did not create", async () => {
  const s = setup();
  await expect(s.call({ action: "start-context-turn", id, text: "Unexpected target" })).rejects.toThrow(/未确认/);
  await s.call({ action: "create-context-thread", settings });
  await expect(s.call({ action: "start-context-turn", id: "cccccccc-1111-2222-3333-dddddddddddd", text: "Another target" })).rejects.toThrow(/未确认/);
  expect(s.send).toHaveBeenCalledTimes(1);
});
it("invalidates first-turn permission when the official connection announces a turn for that target", async () => {
  const s = setup();
  await s.call({ action: "create-context-thread", settings });
  s.notify({ method: "turn/started", params: { threadId: id } });
  await expect(s.call({ action: "start-context-turn", id, text: "Do not duplicate the existing turn" })).rejects.toThrow(/未确认/);
  expect(s.send).toHaveBeenCalledTimes(1);
});
it.each(["before-result", "same-result-batch"])("keeps a started target invalidated when its notification arrives %s", async timing => {
  const s = setup();
  s.send.mockImplementationOnce((_name, requestId) => {
    const started = () => s.notify({ method: "turn/started", params: { threadId: id } });
    if (timing === "before-result") started();
    s.reply({ id: requestId, result: { thread: { id, turns: [], status: { type: "idle" } } } });
    if (timing === "same-result-batch") started();
  });
  await s.call({ action: "create-context-thread", settings });
  await expect(s.call({ action: "start-context-turn", id, text: "Do not add a second turn" })).rejects.toThrow(/未确认/);
  expect(s.send).toHaveBeenCalledTimes(1);
});
it("never transfers first-turn permission to a replacement official connection", async () => {
  const s = setup();
  await s.call({ action: "create-context-thread", settings });
  const replacementSend = vi.fn();
  s.provider.codexMcpConnection = { registerProvider: vi.fn(), sendRequest: replacementSend };
  await expect(s.call({ action: "start-context-turn", id, text: "Do not send on another connection" })).rejects.toThrow(/未确认/);
  expect(replacementSend).not.toHaveBeenCalled();
  expect(s.send).toHaveBeenCalledTimes(1);
});
it.each([
  { id, turns: [{ id: "existing-turn" }], status: { type: "idle" } },
  { id, turns: [], status: { type: "active" } },
  { id, turns: [], status: { type: "idle" }, archived: true },
  { id, status: { type: "idle" } },
])("does not register a nonempty, active, archived or unverified created thread: %j", async thread => {
  const s = setup(thread);
  await s.call({ action: "create-context-thread", settings });
  await expect(s.call({ action: "start-context-turn", id, text: "Do not start" })).rejects.toThrow(/未确认/);
  expect(s.send).toHaveBeenCalledTimes(1);
});
it.each(["throw", "official-error"])("consumes the first-turn allowance on an uncertain %s result without retrying", async failure => {
  const s = setup();
  await s.call({ action: "create-context-thread", settings });
  s.send.mockImplementationOnce((_name, requestId) => {
    if (failure === "throw") throw new Error("private upstream detail");
    s.reply({ id: requestId, error: { message: "private upstream detail" } });
  });
  await expect(s.call({ action: "start-context-turn", id, text: "First attempt" })).rejects.toThrow("官方新会话创建结果未确认");
  await expect(s.call({ action: "start-context-turn", id, text: "Do not retry" })).rejects.toThrow(/未确认/);
  expect(s.send).toHaveBeenCalledTimes(2);
});
it("does not replay a first turn whose official response timed out", async () => {
  vi.useFakeTimers();
  const s = setup();
  try {
    await s.call({ action: "create-context-thread", settings });
    s.send.mockImplementationOnce(() => {});
    const first = expect(s.call({ action: "start-context-turn", id, text: "First attempt" })).rejects.toThrow("官方新会话创建结果未确认");
    await vi.advanceTimersByTimeAsync(30001);
    await first;
    await expect(s.call({ action: "start-context-turn", id, text: "Do not retry" })).rejects.toThrow(/未确认/);
    expect(s.send).toHaveBeenCalledTimes(2);
  } finally { vi.useRealTimers(); }
});
