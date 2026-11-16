import { createRequire } from "node:module";
import { expect, it, vi } from "vitest";
const bridge = createRequire(import.meta.url)("../media/official-bridge.cjs");
const id = "aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb";
const settings = { cwd: "E:/project", model: "model-x", modelProvider: "openai", effort: "none", approvalPolicy: "never", approvalsReviewer: "auto_review", sandboxPolicy: { type: "workspaceWrite", writableRoots: ["E:/project", "E:/data"], networkAccess: false }, disabledPluginIds: [], summary: "auto" };
function setup() {
  let handler!: (r: object) => Promise<unknown>;
  let onResult!: (r: object) => void;
  const send = vi.fn((_name, requestId, method, params) => {
    onResult({ id: requestId, result: { thread: { id }, model: params.model, modelProvider: params.modelProvider, cwd: params.cwd, reasoningEffort: params.config.model_reasoning_effort, approvalPolicy: params.approvalPolicy, approvalsReviewer: params.approvalsReviewer, sandbox: settings.sandboxPolicy } });
  });
  const provider = {
    handleMessage: vi.fn(), sidebarViews: [], editorPanels: new Map(),
    codexMcpConnection: { registerProvider: vi.fn((_name, hooks) => { onResult = hooks.onResult; return { dispose() {} }; }), sendRequest: send },
  };
  bridge.install(provider, { commands: { registerCommand: (_name: string, action: typeof handler) => { handler = action; return { dispose() {} }; } } }, { subscriptions: [] });
  return { call: (r: object) => handler(r), send, provider };
}
it("creates through the existing official process with exact model, effort and permissions", async () => {
  const s = setup();
  expect(await s.call({ action: "create-context-thread", settings })).toMatchObject({ thread: { id }, model: "model-x", reasoningEffort: "none" });
  expect(s.send).toHaveBeenCalledWith(expect.any(String), expect.any(String), "thread/start", expect.objectContaining({ cwd: "E:/project", model: "model-x", approvalPolicy: "never", approvalsReviewer: "auto_review", sandbox: "workspace-write", config: { model_reasoning_effort: "none", "sandbox_workspace_write.writable_roots": ["E:/project", "E:/data"], "sandbox_workspace_write.network_access": false } }));
  expect(s.provider.codexMcpConnection.registerProvider).toHaveBeenCalledTimes(1);
});
it("does not accept arbitrary app-server methods or instruction overrides", async () => {
  const s = setup();
  await expect(s.call({ action: "rpc", method: "turn/start" })).rejects.toThrow();
  await expect(s.call({ action: "create-context-thread", settings: { ...settings, developerInstructions: "override" } })).rejects.toThrow();
  expect(s.send).not.toHaveBeenCalled();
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
