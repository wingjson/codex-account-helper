import { mkdtemp, mkdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const ports = vi.hoisted(() => ({ views: vi.fn(), state: vi.fn(), native: vi.fn(), command: vi.fn(), open: vi.fn(), sidebar: vi.fn(), title: vi.fn(), windowRunning: vi.fn(), home: "" }));
vi.mock("vscode", () => ({ commands: { executeCommand: ports.command }, workspace: { getConfiguration: () => ({get: () => ({})}) } }));
vi.mock("../src/bridge", () => ({ bridgeViews: ports.views, sidebarSession: ports.sidebar, windowSessionRunning: ports.windowRunning }));
vi.mock("../src/sessions", () => ({ codexHome: () => ports.home, readSessionState: ports.state, openSession: ports.open, sessionTitle: ports.title }));
vi.mock("../src/services/codexNativeSessionStatus", async importOriginal => ({ ...await importOriginal<typeof import("../src/services/codexNativeSessionStatus")>(), startNativeCodexSessionTurn: ports.native }));
import { NativeTurnNotSent } from "../src/services/codexNativeSessionStatus";
import { ContextHandoffRuntime } from "../src/contextHandoffRuntime";
import { summaryPrompt } from "../src/contextHandoff";
const id = "aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb", target = "cccccccc-1111-2222-3333-dddddddddddd";
const roots: string[] = [];
const line = (type: string, payload: object, timestamp?: string) => JSON.stringify({ type, payload, timestamp }) + "\n";
beforeEach(() => { Object.values(ports).forEach(v => { if (typeof v === "function") {v.mockReset();} }); });
afterEach(async () => { for (const root of roots.splice(0)) {await rm(root, { recursive: true, force: true });} });
async function setup() {
  const root = await mkdtemp(join(tmpdir(), "context-runtime-")); roots.push(root); ports.home = root;
  const file = join(root, "rollout.jsonl"), data = join(root, "helper"); await mkdir(data);
  let text = line("turn_context", { turn_id: "work", cwd: root, model: "model-x", effort: "high", approval_policy: "never", disabled_plugin_ids: [], sandbox_policy: { type: "danger-full-access" }, permission_profile: { type: "disabled" } });
  await writeFile(file, text);
  ports.views.mockResolvedValue([{ path: `/local/${id}`, surface: "editor", column: 2, active: true }]);
  ports.title.mockImplementation(async selected => selected === id ? "Original task" : undefined);
  ports.state.mockImplementation(async (selected: string) => selected === id
    ? { outcome: "completed", running: false, cwd: root, rolloutPath: file, turnId: "work" }
    : { outcome: "unknown" });
  ports.native.mockImplementation(async (_home, _id, _request, _signal, accepted) => { accepted(_id === id ? "summary" : "continuation"); return true; });
  ports.command.mockImplementation(async (_command, request) => request.action === "start-context-turn"
    ? { turn: { id: "continuation" } }
    : request.action === "complete-context-handoff" ? { activeTarget: true, sourceClosed: true }
    : { thread: { id: target }, model: "model-x", cwd: root, reasoningEffort: "high", approvalPolicy: "never", sandbox: { type: "dangerFullAccess" } });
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
it("advances a persisted pending turn once using the current official window when the legacy owner is unavailable", async () => {
  const s = await setup(), recordFile = join(s.data, "context-handoffs", id + ".json");
  await mkdir(join(s.data, "context-handoffs")); await writeFile(recordFile, JSON.stringify({version:1,id,phase:"pending",cutoff:0,baseline:0,sourceTurnId:"work"}));
  await s.append(line("compacted", {}));
  let turn = "work"; ports.windowRunning.mockResolvedValue(false);
  ports.state.mockImplementation(async (thread, readRunning) => thread === id ? { outcome: "completed", cwd: s.root, rolloutPath: s.file, turnId: turn,
    running: await readRunning(s.root, thread, s.file) } : {outcome:"unknown"});
  const original = ports.command.getMockImplementation()!;
  ports.command.mockImplementation(async (name, req) => req.action === "start-context-summary" ? {turn:{id:"result"}} : original(name, req));
  await s.runtime.tick(); await s.runtime.tick();
  expect(ports.command.mock.calls.filter(([,r]) => r.action === "start-context-summary")).toHaveLength(1);
  expect(ports.native).not.toHaveBeenCalled();
  turn = "result";
  await s.append(line("event_msg",{type:"task_started",turn_id:turn}) + line("event_msg",{type:"user_message",message:summaryPrompt}) +
    line("event_msg",{type:"task_complete",turn_id:turn,last_agent_message:JSON.stringify({status:"complete",summary:"Finished"})}));
  await s.runtime.tick(); await s.runtime.tick();
  expect(JSON.parse(await readFile(recordFile,"utf8")).phase).toBe("done");
  expect(ports.command.mock.calls.filter(([,r]) => r.action === "start-context-turn")).toHaveLength(1);
});
it("rearms a cancelled legacy handoff only for a later compaction and opens its continuation once", async () => {
  const s = await setup(); await s.runtime.tick();
  const file = join(s.data, "context-handoffs", `${id}.json`);
  const oldRecord = JSON.parse(await readFile(file, "utf8"));
  await writeFile(file, JSON.stringify({ ...oldRecord, phase: "cancelled", sourceTurnId: "old-work", summaryTurnId: "old-summary" }));
  const cancelledAt = new Date("2026-11-17T11:10:05.492Z");
  await utimes(file, cancelledAt, cancelledAt);
  // The original cutoff predates what was already consumed at cancellation.
  await s.append(line("compacted", {}, "2026-11-17T11:08:01.000Z"));
  await s.runtime.tick();
  expect(ports.native).not.toHaveBeenCalled();
  expect(JSON.parse(await readFile(file, "utf8")).phase).toBe("cancelled");

  await s.append(line("compacted", {}, "2026-11-19T01:57:08.870Z"));
  await s.runtime.tick();
  expect(ports.native).toHaveBeenCalledTimes(1);
  expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({ phase: "summarizing", sourceTurnId: "work", summaryTurnId: "summary" });

  await s.append(line("event_msg", { type: "task_started", turn_id: "summary" }) + line("event_msg", { type: "user_message", message: summaryPrompt })
    + line("event_msg", { type: "task_complete", turn_id: "summary", last_agent_message: JSON.stringify({ status: "complete", summary: "The prior work is complete" }) }));
  ports.state.mockImplementation(async selected => selected === id
    ? { outcome: "completed", running: false, cwd: s.root, rolloutPath: s.file, turnId: "summary" }
    : { outcome: "unknown" });
  await s.runtime.tick();
  const reloaded = new ContextHandoffRuntime(s.data, () => true, vi.fn()); await reloaded.tick();
  expect(ports.native).toHaveBeenCalledTimes(1);
  expect(ports.command.mock.calls.filter(([, request]) => request.action === "start-context-turn")).toHaveLength(1);
  expect(ports.open).toHaveBeenCalledExactlyOnceWith(target, { column: 2 });
  expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({ phase: "done", targetId: target });
  s.runtime.dispose(); reloaded.dispose();
});
it("opens the new editor in the original column and keeps continuation settings", async () => {
  const s = await setup(); await s.runtime.tick(); await s.append(line("compacted", {})); await s.runtime.tick();
  await s.append(line("turn_context", { turn_id: "summary", cwd: s.root, model: "model-x", effort: "high", approval_policy: "never", disabled_plugin_ids: [], sandbox_policy: { type: "danger-full-access" } }) + line("event_msg", { type: "user_message", message: summaryPrompt }) + line("event_msg", { type: "task_complete", turn_id: "summary", last_agent_message: JSON.stringify({ status: "continue", summary: "Continue the existing authorized step" }) }));
  ports.state.mockImplementation(async selected => selected === id
    ? { outcome: "completed", running: false, cwd: s.root, rolloutPath: s.file, turnId: "summary" }
    : { outcome: "unknown" });
  await s.runtime.tick();
  expect(ports.open).toHaveBeenCalledWith(target, { column: 2 });
  expect(ports.native).toHaveBeenCalledTimes(1);
  expect(ports.native.mock.calls[0]?.[1]).toBe(id);
  expect(ports.command).toHaveBeenCalledWith("codexAccountHelper.bridge", expect.objectContaining({
    action: "create-context-thread", settings: expect.objectContaining({ model: "model-x", effort: "high", sandboxPolicy: { type: "dangerFullAccess" }, approvalPolicy: "never", disabledPluginIds: [] }),
  }));
  expect(ports.command).toHaveBeenCalledWith("codexAccountHelper.bridge", {
    action: "start-context-turn", id: target, text: expect.stringContaining("Continue the existing authorized step"),
  });
  expect(ports.command).toHaveBeenCalledWith("codexAccountHelper.bridge", {
    action: "rename-context-thread", id: target, title: expect.stringMatching(new RegExp(`^续接 — ${basename(s.root)} — Original task · \\d{4}-\\d{2}-\\d{2} #1$`)),
  });
  expect(ports.command).toHaveBeenLastCalledWith("codexAccountHelper.bridge", { action: "complete-context-handoff", source: id, target });
  const row = JSON.parse(await readFile(join(s.data, "context-handoffs", `${id}.json`), "utf8"));
  expect(row).toMatchObject({ phase: "done", targetId: target }); s.runtime.dispose();
});
it("reserves different daily numbers when two windows create continuations together", async () => {
  const s = await setup();
  const second = "eeeeeeee-1111-2222-3333-ffffffffffff", secondTarget = "11111111-2222-3333-4444-555555555555";
  const directory = join(s.data, "context-handoffs");
  await mkdir(directory);
  const settings = {
    cwd: s.root, model: "model-x", effort: "high", approvalPolicy: "never",
    sandboxPolicy: { type: "dangerFullAccess" }, disabledPluginIds: [],
  };
  const summary = { status: "continue", summary: "Finish the authorized step" };
  await s.append(line("event_msg", { type: "task_started", turn_id: "summary" }) +
    line("event_msg", { type: "user_message", message: summaryPrompt }) +
    line("event_msg", { type: "task_complete", turn_id: "summary", last_agent_message: JSON.stringify(summary) }));
  for (const source of [id, second]) {
    await writeFile(join(directory, `${source}.json`), JSON.stringify({
      version: 1, id: source, phase: "ready", baseline: 0, cutoff: 0, summaryTurnId: "summary",
      logPath: s.file, settings, summary, targetTitle: "2020-01-01 续接 · Original task",
    }));
  }
  const firstView = { path: `/local/${id}`, surface: "editor", column: 2, active: true };
  const secondView = { ...firstView, path: `/local/${second}`, column: 3 };
  ports.views.mockResolvedValueOnce([firstView]).mockResolvedValueOnce([secondView]).mockResolvedValue([firstView, secondView]);
  ports.state.mockImplementation(async selected => [id, second].includes(selected)
    ? { outcome: "completed", running: false, cwd: s.root, rolloutPath: s.file, turnId: "summary" }
    : { outcome: "unknown" });
  const originalCommand = ports.command.getMockImplementation()!;
  const targets = [target, secondTarget];
  ports.command.mockImplementation(async (command, request) => {
    const response = await originalCommand(command, request);
    return request.action === "create-context-thread" ? { ...response, thread: { id: targets.shift() } } : response;
  });
  const otherWindow = new ContextHandoffRuntime(s.data, () => true, vi.fn());
  await Promise.all([s.runtime.tick(), otherWindow.tick()]);
  const titles = ports.command.mock.calls.filter(([, request]) => request.action === "rename-context-thread").map(([, request]) => request.title).sort();
  expect(titles).toEqual([1, 2].map(number =>
    expect.stringMatching(new RegExp(`^续接 — ${basename(s.root)} — Original task · \\d{4}-\\d{2}-\\d{2} #${number}$`))));
  expect(titles[0]).not.toContain("2020-01-01");
  s.runtime.dispose(); otherWindow.dispose();
});
it.each([true, false])("checks the created thread native cwd identity, same directory=%s", async same => {
  const s = await setup(); await s.runtime.tick(); await s.append(line("compacted", {})); await s.runtime.tick();
  await s.append(line("turn_context", { turn_id: "summary", cwd: s.root, model: "model-x", effort: "high", approval_policy: "never", disabled_plugin_ids: [], sandbox_policy: { type: "danger-full-access" } }) + line("event_msg", { type: "user_message", message: summaryPrompt }) + line("event_msg", { type: "task_complete", turn_id: "summary", last_agent_message: JSON.stringify({ status: "continue", summary: "Continue the existing authorized step" }) }));
  ports.state.mockImplementation(async selected => ({ outcome: "completed", running: false, cwd: s.root, rolloutPath: s.file, ...(selected === id ? { turnId: "summary" } : {}) }));
  ports.command.mockImplementation(async (_command, request) => request.action === "start-context-turn"
    ? { turn: { id: "continuation" } }
    : request.action === "complete-context-handoff" ? { activeTarget: true, sourceClosed: true }
    : { thread: { id: target }, model: "model-x", cwd: "\\\\?\\" + s.root + (same ? "" : "/different"), reasoningEffort: "high", approvalPolicy: "never", sandbox: { type: "dangerFullAccess" } });
  await s.runtime.tick();
  const row = JSON.parse(await readFile(join(s.data, "context-handoffs", `${id}.json`), "utf8"));
  expect(row.phase).toBe(same ? "done" : "unknown");
  expect(ports.native).toHaveBeenCalledTimes(1);
  expect(ports.command.mock.calls.filter(([, request]) => request.action === "start-context-turn")).toHaveLength(same ? 1 : 0);
  s.runtime.dispose();
});
it("keeps a compacted source pending until its original owner is explicitly idle", async () => {
  const s = await setup();
  ports.state.mockResolvedValue({ outcome: "completed", cwd: s.root, rolloutPath: s.file, turnId: "work" });
  await s.runtime.tick(); await s.append(line("compacted", {})); await s.runtime.tick();
  expect(ports.native).not.toHaveBeenCalled();
  expect(ports.command).not.toHaveBeenCalled();
  const row = JSON.parse(await readFile(join(s.data, "context-handoffs", `${id}.json`), "utf8"));
  expect(row.phase).toBe("pending");
  s.runtime.dispose();
});
it.each([
  { outcome: "active", running: true },
  { outcome: "completed", running: false, turnId: "other-user-turn" },
  { outcome: "archived" },
  { outcome: "unknown", goalStatus: "paused" },
])("does not submit a fresh-target first turn when its state changed to %j", async targetState => {
  const s = await setup(); await s.runtime.tick(); await s.append(line("compacted", {})); await s.runtime.tick();
  await s.append(line("turn_context", { turn_id: "summary", cwd: s.root, model: "model-x", effort: "high", approval_policy: "never", disabled_plugin_ids: [], sandbox_policy: { type: "danger-full-access" } }) + line("event_msg", { type: "user_message", message: summaryPrompt }) + line("event_msg", { type: "task_complete", turn_id: "summary", last_agent_message: JSON.stringify({ status: "continue", summary: "Continue only remaining work" }) }));
  ports.state.mockImplementation(async selected => selected === id
    ? { outcome: "completed", running: false, cwd: s.root, rolloutPath: s.file, turnId: "summary" }
    : targetState);
  await s.runtime.tick(); await s.runtime.tick();
  expect(ports.native).toHaveBeenCalledTimes(1);
  expect(ports.command.mock.calls.filter(([, request]) => request.action === "start-context-turn")).toHaveLength(0);
  const row = JSON.parse(await readFile(join(s.data, "context-handoffs", `${id}.json`), "utf8"));
  expect(row.phase).toBe("unknown");
  s.runtime.dispose();
});
it("does not resend when the first-turn bridge result is unconfirmed", async () => {
  const s = await setup(); await s.runtime.tick(); await s.append(line("compacted", {})); await s.runtime.tick();
  await s.append(line("turn_context", { turn_id: "summary", cwd: s.root, model: "model-x", effort: "high", approval_policy: "never", disabled_plugin_ids: [], sandbox_policy: { type: "danger-full-access" } }) + line("event_msg", { type: "user_message", message: summaryPrompt }) + line("event_msg", { type: "task_complete", turn_id: "summary", last_agent_message: JSON.stringify({ status: "continue", summary: "Continue only remaining work" }) }));
  ports.state.mockImplementation(async selected => selected === id
    ? { outcome: "completed", running: false, cwd: s.root, rolloutPath: s.file, turnId: "summary" }
    : { outcome: "unknown" });
  ports.command.mockImplementation(async (_command, request) => request.action === "start-context-turn"
    ? { turn: {} }
    : { thread: { id: target }, model: "model-x", cwd: s.root, reasoningEffort: "high", approvalPolicy: "never", sandbox: { type: "dangerFullAccess" } });
  await s.runtime.tick(); await s.runtime.tick();
  expect(ports.command.mock.calls.filter(([, request]) => request.action === "start-context-turn")).toHaveLength(1);
  expect(ports.native).toHaveBeenCalledTimes(1);
  const row = JSON.parse(await readFile(join(s.data, "context-handoffs", `${id}.json`), "utf8"));
  expect(row.phase).toBe("unknown");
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

it("keeps a sent handoff retryable until the page switch is confirmed, without sending another first turn", async () => {
  const s = await setup(); await s.runtime.tick(); await s.append(line("compacted", {})); await s.runtime.tick();
  await s.append(line("turn_context", { turn_id: "summary", cwd: s.root, model: "model-x", effort: "high", approval_policy: "never", disabled_plugin_ids: [], sandbox_policy: {type:"danger-full-access"} })
    + line("event_msg", {type:"user_message",message:summaryPrompt})
    + line("event_msg", {type:"task_complete",turn_id:"summary",last_agent_message:JSON.stringify({status:"complete",summary:"All requested work is complete"})}));
  ports.state.mockImplementation(async selected => selected === id ? {outcome:"completed",running:false,cwd:s.root,rolloutPath:s.file,turnId:"summary"} : {outcome:"unknown"});
  const originalCommand = ports.command.getMockImplementation()!;
  let switched = false;
  ports.command.mockImplementation(async (command, request) => request.action === "complete-context-handoff" ? {activeTarget:switched,sourceClosed:switched} : originalCommand(command,request));
  await s.runtime.tick();
  const file = join(s.data,"context-handoffs",`${id}.json`);
  expect(JSON.parse(await readFile(file,"utf8")).phase).toBe("sent");
  ports.title.mockImplementation(async selected => selected === target ? "My custom name" : "Original task");
  switched = true; await new ContextHandoffRuntime(s.data, () => true, vi.fn()).tick();
  expect(ports.command.mock.calls.filter(([,request]) => request.action === "rename-context-thread")).toHaveLength(1);
  expect(JSON.parse(await readFile(file,"utf8")).phase).toBe("done");
  expect(ports.command.mock.calls.filter(([,request]) => request.action === "start-context-turn")).toHaveLength(1);
  s.runtime.dispose();
});
it("does not run after disabling or disposal", async () => {
  const s = await setup(); const disabled = new ContextHandoffRuntime(s.data, () => false, vi.fn());
  await disabled.tick(); expect(ports.views).not.toHaveBeenCalled();
  s.runtime.dispose(); await s.runtime.tick(); expect(ports.views).not.toHaveBeenCalled();
});
it.each(["disconnected", "loading"])("rechecks a finished source when the native owner is %s before sending", async status => {
  const s = await setup();
  try {
    await s.runtime.tick();
    if (status === "loading") ports.native.mockRejectedValueOnce(new NativeTurnNotSent("owner loading"));
    else ports.native.mockResolvedValueOnce(false);
    await s.append(line("compacted", {}));
    await s.runtime.tick();
    const file = join(s.data, "context-handoffs", id + ".json");
    const persisted = async () => JSON.parse(await readFile(file, "utf8"));
    expect(await persisted()).toMatchObject({ phase: "pending", sourceTurnId: "work" });
    expect(ports.command).not.toHaveBeenCalled();
    await s.runtime.tick();
    expect(await persisted()).toMatchObject({ phase: "summarizing", summaryTurnId: "summary" });
    expect(ports.native).toHaveBeenCalledTimes(2);
  } finally {
    s.runtime.dispose();
  }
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
