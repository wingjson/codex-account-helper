import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const ports = vi.hoisted(() => ({ views: vi.fn(), state: vi.fn(), native: vi.fn(), command: vi.fn(), open: vi.fn(), sidebar: vi.fn(), home: "" }));
vi.mock("vscode", () => ({ commands: { executeCommand: ports.command } }));
vi.mock("../src/bridge", () => ({ bridgeViews: ports.views, sidebarSession: ports.sidebar }));
vi.mock("../src/sessions", () => ({ codexHome: () => ports.home, readSessionState: ports.state, openSession: ports.open }));
vi.mock("../src/services/codexNativeSessionStatus", () => ({ startNativeCodexSessionTurn: ports.native }));
import { ContextHandoffRuntime } from "../src/contextHandoffRuntime";
import { summaryPrompt } from "../src/contextHandoff";
const id = "aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb", target = "cccccccc-1111-2222-3333-dddddddddddd";
const roots: string[] = [];
const line = (type: string, payload: object) => JSON.stringify({ type, payload }) + "\n";
beforeEach(() => { Object.values(ports).forEach(v => { if (typeof v === "function") {v.mockReset();} }); });
afterEach(async () => { for (const root of roots.splice(0)) {await rm(root, { recursive: true, force: true });} });
async function setup() {
  const root = await mkdtemp(join(tmpdir(), "context-runtime-")); roots.push(root); ports.home = root;
  const file = join(root, "rollout.jsonl"), data = join(root, "helper"); await mkdir(data);
  let text = line("turn_context", { turn_id: "work", cwd: root, model: "model-x", effort: "high", approval_policy: "never", disabled_plugin_ids: [], sandbox_policy: { type: "danger-full-access" }, permission_profile: { type: "disabled" } });
  await writeFile(file, text);
  ports.views.mockResolvedValue([{ path: `/local/${id}`, surface: "editor", column: 2, active: true }]);
  ports.state.mockImplementation(async (selected: string) => ({ outcome: "completed", running: false, cwd: root, rolloutPath: file, ...(selected === id ? { turnId: "work" } : {}) }));
  ports.native.mockImplementation(async (_home, _id, _request, _signal, accepted) => { accepted(_id === id ? "summary" : "continuation"); return true; });
  ports.command.mockResolvedValue({ thread: { id: target }, model: "model-x", cwd: root, reasoningEffort: "high", approvalPolicy: "never", sandbox: { type: "dangerFullAccess" } });
  ports.open.mockResolvedValue(undefined);
  const notice = vi.fn(), runtime = new ContextHandoffRuntime(data, () => true, notice);
  return { root, file, data, runtime, notice, append: async (value: string) => {text += value; await writeFile(file, text);} };
}
it("watches only open exact IDs and submits a summary through the source owner after compaction", async () => {
  const s = await setup(); await s.runtime.tick();
  await s.append(line("compacted", {})); await s.runtime.tick();
  expect(ports.native).toHaveBeenCalledWith(s.root, id, expect.objectContaining({ threadId: id, input: [{ type: "text", text: summaryPrompt, text_elements: [] }], outputSchema: expect.any(Object) }), undefined, expect.any(Function));
  expect(ports.command).not.toHaveBeenCalled(); s.runtime.dispose();
});
it("opens the new editor in the original column and keeps continuation settings", async () => {
  const s = await setup(); await s.runtime.tick(); await s.append(line("compacted", {})); await s.runtime.tick();
  await s.append(line("turn_context", { turn_id: "summary", cwd: s.root, model: "model-x", effort: "high", approval_policy: "never", disabled_plugin_ids: [], sandbox_policy: { type: "danger-full-access" } }) + line("event_msg", { type: "user_message", message: summaryPrompt }) + line("event_msg", { type: "task_complete", turn_id: "summary", last_agent_message: JSON.stringify({ status: "continue", summary: "Continue the existing authorized step" }) }));
  ports.state.mockImplementation(async selected => ({ outcome: "completed", running: false, cwd: s.root, rolloutPath: s.file, ...(selected === id ? { turnId: "summary" } : {}) }));
  await s.runtime.tick();
  expect(ports.open).toHaveBeenCalledWith(target, { column: 2 });
  expect(ports.native).toHaveBeenLastCalledWith(s.root, target, expect.objectContaining({ model: "model-x", effort: "high", sandboxPolicy: { type: "dangerFullAccess" }, approvalPolicy: "never", disabledPluginIds: [] }), undefined, expect.any(Function));
  const row = JSON.parse(await readFile(join(s.data, "context-handoffs", `${id}.json`), "utf8"));
  expect(row).toMatchObject({ phase: "done", targetId: target }); s.runtime.dispose();
});
it.each([true, false])("checks the created thread native cwd identity, same directory=%s", async same => {
  const s = await setup(); await s.runtime.tick(); await s.append(line("compacted", {})); await s.runtime.tick();
  await s.append(line("turn_context", { turn_id: "summary", cwd: s.root, model: "model-x", effort: "high", approval_policy: "never", disabled_plugin_ids: [], sandbox_policy: { type: "danger-full-access" } }) + line("event_msg", { type: "user_message", message: summaryPrompt }) + line("event_msg", { type: "task_complete", turn_id: "summary", last_agent_message: JSON.stringify({ status: "continue", summary: "Continue the existing authorized step" }) }));
  ports.state.mockImplementation(async selected => ({ outcome: "completed", running: false, cwd: s.root, rolloutPath: s.file, ...(selected === id ? { turnId: "summary" } : {}) }));
  ports.command.mockResolvedValue({ thread: { id: target }, model: "model-x", cwd: "\\\\?\\" + s.root + (same ? "" : "/different"), reasoningEffort: "high", approvalPolicy: "never", sandbox: { type: "dangerFullAccess" } });
  await s.runtime.tick();
  const row = JSON.parse(await readFile(join(s.data, "context-handoffs", `${id}.json`), "utf8"));
  expect(row.phase).toBe(same ? "done" : "unknown");
  expect(ports.native).toHaveBeenCalledTimes(same ? 2 : 1);
  s.runtime.dispose();
});
it("serializes two windows against the same source, including a reload", async () => {
  const s = await setup(), second = new ContextHandoffRuntime(s.data, () => true, vi.fn());
  await Promise.all([s.runtime.tick(), second.tick()]);
  await s.append(line("compacted", {})); await Promise.all([s.runtime.tick(), second.tick()]);
  expect(ports.native).toHaveBeenCalledTimes(1);
  await new ContextHandoffRuntime(s.data, () => true, vi.fn()).tick();
  expect(ports.native).toHaveBeenCalledTimes(1); s.runtime.dispose(); second.dispose();
});
it("does not run after disabling or disposal", async () => {
  const s = await setup(); const disabled = new ContextHandoffRuntime(s.data, () => false, vi.fn());
  await disabled.tick(); expect(ports.views).not.toHaveBeenCalled();
  s.runtime.dispose(); await s.runtime.tick(); expect(ports.views).not.toHaveBeenCalled();
});
it("keeps watching the new conversation for its own first compaction", async () => {
  const s = await setup();
  await mkdir(join(s.data, "context-handoffs"));
  await writeFile(join(s.data, "context-handoffs", `${id}.json`), JSON.stringify({ version: 1, id, phase: "done", baseline: 0, cutoff: 0, targetId: target }));
  ports.views.mockResolvedValue([{ path: `/local/${target}`, surface: "editor", column: 2, active: true }]);
  ports.state.mockResolvedValue({ outcome: "completed", running: false, cwd: s.root, rolloutPath: s.file, turnId: "work" });
  await s.runtime.tick(); await s.append(line("compacted", {})); await s.runtime.tick();
  expect(ports.native).toHaveBeenCalledWith(s.root, target, expect.objectContaining({ input: [{ type: "text", text: summaryPrompt, text_elements: [] }] }), undefined, expect.any(Function));
});
it("does not summarize a different user turn that completed just before submission", async () => {
  const s = await setup(); let reads = 0;
  ports.state.mockImplementation(async () => ({ outcome: "completed", running: false, cwd: s.root, rolloutPath: s.file, turnId: ++reads >= 5 ? "new-user-turn" : "work" }));
  await s.runtime.tick(); await s.append(line("compacted", {})); await s.runtime.tick();
  expect(ports.native).not.toHaveBeenCalled();
});
it("does not absorb a live compaction into old history while backfilling a large journal, even after reload", async () => {
  const s = await setup();
  await s.append(line("event_msg", { type: "user_message", message: "x".repeat(2 * 1024 * 1024) }));
  await s.runtime.tick();
  await s.append(line("compacted", {}));
  s.runtime.dispose();
  const reloaded = new ContextHandoffRuntime(s.data, () => true, vi.fn());
  await reloaded.tick(); await reloaded.tick();
  expect(ports.native).toHaveBeenCalledTimes(1);
  reloaded.dispose();
});

it("inherits real user quotes across a second handoff without upgrading the automatic first message into user intent", async () => {
  const s = await setup(); await mkdir(join(s.data, "context-handoffs"));
  const original = { logPath: join(s.root, "original.jsonl"), sourceLine: 7, text: "只复用已有认证，不新增 token" };
  await writeFile(join(s.data, "context-handoffs", `${id}.json`), JSON.stringify({ version: 1, id, phase: "done", baseline: 0, cutoff: 0, targetId: target, recentUserMessages: [original] }));
  await s.append(line("event_msg", { type: "user_message", message: `接续原 Codex 对话 ${id} 的任务。这是全新对话，只携带以下交接摘要。\n助手推测新增一套凭证` }) + line("event_msg", { type: "user_message", message: "也不要顺手改报名模块" }));
  ports.views.mockResolvedValue([{ path: `/local/${target}`, surface: "editor", column: 2, active: true }]);
  ports.state.mockResolvedValue({ outcome: "completed", running: false, cwd: s.root, rolloutPath: s.file, turnId: "work" });
  await s.runtime.tick(); await s.append(line("compacted", {})); await s.runtime.tick();
  const row = JSON.parse(await readFile(join(s.data, "context-handoffs", `${target}.json`), "utf8"));
  expect(row.recentUserMessages).toEqual([original, { logPath: s.file, sourceLine: 3, text: "也不要顺手改报名模块" }]);
  s.runtime.dispose();
});

it("still cancels when a filtered metadata message steers the summary turn", async () => {
  const s = await setup(); await s.runtime.tick(); await s.append(line("compacted", {})); await s.runtime.tick();
  await s.append(line("turn_context", { turn_id: "summary", cwd: s.root, model: "model-x", effort: "high", approval_policy: "never", disabled_plugin_ids: [], sandbox_policy: { type: "danger-full-access" } }) + line("event_msg", { type: "user_message", message: summaryPrompt }) + line("event_msg", { type: "user_message", message: "<environment_context>updated</environment_context>" }) + line("event_msg", { type: "task_complete", turn_id: "summary", last_agent_message: JSON.stringify({ status: "continue", summary: "pending authorized work" }) }));
  ports.state.mockResolvedValue({ outcome: "completed", running: false, cwd: s.root, rolloutPath: s.file, turnId: "summary" });
  await s.runtime.tick();
  expect(ports.command).not.toHaveBeenCalled();
  const row = JSON.parse(await readFile(join(s.data, "context-handoffs", `${id}.json`), "utf8")); expect(row.phase).toBe("cancelled"); s.runtime.dispose();
});

it("refreshes predecessor links created by another window after the initial tick", async () => {
  const s = await setup(); await s.runtime.tick();
  const original = { logPath: join(s.root, "original.jsonl"), sourceLine: 9, text: "不要扩大需求，不新增认证" };
  await writeFile(join(s.data, "context-handoffs", `${id}.json`), JSON.stringify({ version: 1, id, phase: "done", baseline: 0, cutoff: 0, targetId: target, recentUserMessages: [original] }));
  ports.views.mockResolvedValue([{ path: `/local/${target}`, surface: "editor", column: 2, active: true }]);
  ports.state.mockResolvedValue({ outcome: "completed", running: false, cwd: s.root, rolloutPath: s.file, turnId: "work" });
  await s.runtime.tick(); await s.append(line("compacted", {})); await s.runtime.tick();
  const row = JSON.parse(await readFile(join(s.data, "context-handoffs", `${target}.json`), "utf8")); expect(row.recentUserMessages).toEqual([original]); s.runtime.dispose();
});
