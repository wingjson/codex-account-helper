import { describe, expect, it, vi } from "vitest";
import { ContextHandoff, summaryPrompt, type HandoffRecord, type HandoffSnapshot, type HandoffPorts } from "../src/contextHandoff";

const oldId = "aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb";
const newId = "cccccccc-1111-2222-3333-dddddddddddd";
function setup() {
  let saved: HandoffRecord | undefined;
  let enabled = true;
  const snapshot: HandoffSnapshot = {
    id: oldId, logPath: "C:/codex/rollout.jsonl", cwd: "E:/project", caughtUp: true, recentUserMessages: [],
    compaction: 4, historicalCompaction: 4, cutoff: 100, compactionTurnId: "work", turnId: "work", running: false,
    outcome: "completed", settings: {
      cwd: "E:/project", model: "test-model", effort: "xhigh", approvalPolicy: "never",
      sandboxPolicy: { type: "workspaceWrite", writableRoots: ["E:/project"], networkAccess: false },
      approvalsReviewer: "auto_review", disabledPluginIds: ["disabled-one"], summary: "auto",
    },
  };
  const ports: HandoffPorts = {
    allowed: () => enabled,
    load: async () => saved && structuredClone(saved),
    save: async row => { saved = structuredClone(row); },
    snapshot: async () => structuredClone(snapshot),
    startSummary: vi.fn(async () => "summary-turn"),
    create: vi.fn(async () => newId),
    open: vi.fn(async () => {}),
    startContinuation: vi.fn(async () => "new-turn"),
    notice: vi.fn(),
  };
  return { ports, snapshot, engine: new ContextHandoff(ports), row: () => saved!, disable: () => { enabled = false; } };
}
async function compact(s: ReturnType<typeof setup>) {
  await s.engine.step(oldId);
  s.snapshot.compaction++;
  await s.engine.step(oldId);
}
function summary(s: ReturnType<typeof setup>, status = "continue") {
  s.snapshot.turnId = "summary-turn";
  s.snapshot.lastUserMessage = summaryPrompt;
  s.snapshot.message = JSON.stringify({ status, summary: "Goal, changes, tests, remaining step; taskId=existing-task runId=existing-run stepKey=original" });
}

describe("first compaction handoff", () => {
  it.each([true, false])("compares native directory identity without changing settings, same directory=%s", async same => {
    const s = setup();
    s.snapshot.cwd = "\\\\?\\" + s.snapshot.cwd + (same ? "" : "/different");
    await compact(s);
    if (same) {
      expect(s.ports.startSummary).toHaveBeenCalledExactlyOnceWith(oldId, summaryPrompt, s.snapshot.settings, "work");
      expect(s.row().settings?.cwd).toBe("E:/project");
    } else {
      expect(s.ports.startSummary).not.toHaveBeenCalled();
      expect(s.row().phase).toBe("failed");
    }
  });
  it("rechecks an unsubmitted native-directory validation failure after the old window reloads", async () => {
    const s = setup();
    await s.ports.save({ version: 1, id: oldId, phase: "failed", baseline: 4, cutoff: 100, sourceTurnId: "older-work" });
    s.snapshot.compaction = 5; s.snapshot.cwd = "\\\\?\\" + s.snapshot.cwd;
    s.snapshot.running = true; s.snapshot.outcome = "active";
    await s.engine.step(oldId);
    expect(s.row()).toMatchObject({ phase: "pending", baseline: 4, cutoff: 100, sourceTurnId: "work" });
    expect(s.ports.startSummary).not.toHaveBeenCalled();
    s.snapshot.running = false; s.snapshot.outcome = "completed";
    await s.engine.step(oldId);
    expect(s.ports.startSummary).toHaveBeenCalledTimes(1);
  });
  it.each(["submitted", "different-directory", "stopped", "unknown-result"])("does not rearm a failed handoff with %s", async reason => {
    const s = setup();
    await s.ports.save({ version: 1, id: oldId, phase: reason === "unknown-result" ? "unknown" : "failed", baseline: 4, cutoff: 100,
      ...(reason === "submitted" ? { summaryTurnId: "accepted-summary" } : {}) });
    s.snapshot.compaction = 5; s.snapshot.cwd = "\\\\?\\" + s.snapshot.cwd + (reason === "different-directory" ? "/different" : "");
    if (reason === "stopped") s.snapshot.outcome = "stopped";
    await s.engine.step(oldId);
    expect(s.ports.startSummary).not.toHaveBeenCalled();
    expect(s.row().phase).toBe(reason === "unknown-result" ? "unknown" : reason === "stopped" ? "cancelled" : "failed");
    if (reason === "stopped") {
      s.snapshot.outcome = "active"; s.snapshot.running = true; s.snapshot.turnId = "new-user-work";
      await s.engine.step(oldId);
      s.snapshot.outcome = "completed"; s.snapshot.running = false;
      await s.engine.step(oldId);
      expect(s.ports.startSummary).not.toHaveBeenCalled();
      expect(s.row().phase).toBe("cancelled");
    }
  });
  it("ignores old compactions then asks only the verified idle source for a summary", async () => {
    const s = setup();
    await s.engine.step(oldId);
    expect(s.ports.startSummary).not.toHaveBeenCalled();
    s.snapshot.compaction++;
    s.snapshot.running = true; s.snapshot.outcome = "active";
    await s.engine.step(oldId);
    expect(s.ports.startSummary).not.toHaveBeenCalled();
    s.snapshot.running = false; s.snapshot.outcome = "completed";
    await s.engine.step(oldId);
    expect(s.ports.startSummary).toHaveBeenCalledTimes(1);
    expect(s.row().summaryTurnId).toBe("summary-turn");
  });

  it("creates a fresh thread, preserves all execution settings and sends the summary once", async () => {
    const s = setup(); await compact(s); summary(s);
    await s.engine.step(oldId);
    expect(s.ports.create).toHaveBeenCalledWith(s.snapshot.settings);
    expect(s.ports.open).toHaveBeenCalledWith(oldId, newId);
    expect(s.ports.startContinuation).toHaveBeenCalledWith(newId, expect.stringContaining("existing-task"), s.snapshot.settings);
    expect(s.row()).toMatchObject({ phase: "done", targetId: newId, targetTurnId: "new-turn" });
    await new ContextHandoff(s.ports).step(oldId);
    expect(s.ports.create).toHaveBeenCalledTimes(1);
    expect(s.ports.startContinuation).toHaveBeenCalledTimes(1);
  });

  it.each(["stopped", "paused", "interrupted", "unknown"] as const)("does not resume a %s source", async outcome => {
    const s = setup(); await s.engine.step(oldId); s.snapshot.compaction++; s.snapshot.outcome = outcome;
    await s.engine.step(oldId);
    expect(s.ports.startSummary).not.toHaveBeenCalled();
  });

  it("waits for caught-up logs, an explicitly idle owner and inactive goal", async () => {
    const s = setup(); await s.engine.step(oldId); s.snapshot.compaction++;
    s.snapshot.caughtUp = false; await s.engine.step(oldId);
    s.snapshot.caughtUp = true; s.snapshot.running = undefined; await s.engine.step(oldId);
    s.snapshot.running = false; s.snapshot.goalStatus = "active"; await s.engine.step(oldId);
    expect(s.ports.startSummary).not.toHaveBeenCalled();
  });

  it("cancels if the user has started a different source turn", async () => {
    const s = setup(); await compact(s); summary(s); s.snapshot.turnId = "user-new-turn";
    await s.engine.step(oldId);
    expect(s.ports.create).not.toHaveBeenCalled();
    expect(s.row().phase).toBe("cancelled");
  });

  it("keeps an unsubmitted handoff pending across a new user turn and summarizes the latest completed turn", async () => {
    const s = setup(); await s.engine.step(oldId);
    s.snapshot.compaction++; s.snapshot.running = true; s.snapshot.outcome = "active";
    await s.engine.step(oldId);
    s.snapshot.turnId = "latest-work";
    await s.engine.step(oldId);
    expect(s.row()).toMatchObject({ phase: "pending", sourceTurnId: "latest-work" });
    expect(s.ports.startSummary).not.toHaveBeenCalled();
    s.snapshot.running = false; s.snapshot.outcome = "completed";
    await s.engine.step(oldId);
    expect(s.ports.startSummary).toHaveBeenCalledExactlyOnceWith(oldId, summaryPrompt, s.snapshot.settings, "latest-work");
  });

  it("rechecks the source after opening the new conversation before sending", async () => {
    const s = setup(); await compact(s); summary(s);
    vi.mocked(s.ports.open).mockImplementation(async () => { s.snapshot.turnId = "user-new-turn"; });
    await s.engine.step(oldId);
    expect(s.ports.startContinuation).not.toHaveBeenCalled();
    expect(s.row().phase).toBe("cancelled");
  });
  it.each(["blocked", "paused", "budget_limited", "usage_limited"])("honors a goal becoming %s during opening", async status => {
    const s = setup(); await compact(s); summary(s);
    vi.mocked(s.ports.open).mockImplementation(async () => { s.snapshot.goalStatus = status; });
    await s.engine.step(oldId);
    expect(s.ports.startContinuation).not.toHaveBeenCalled();
  });

  it("does not ignore user steering inside the accepted summary turn", async () => {
    const s = setup(); await compact(s); summary(s); s.snapshot.lastUserMessage = "Stop, new instructions";
    await s.engine.step(oldId);
    expect(s.ports.create).not.toHaveBeenCalled();
    expect(s.row().phase).toBe("cancelled");
  });

  it("never replays an uncertain submission after reload", async () => {
    const s = setup();
    vi.mocked(s.ports.startSummary).mockRejectedValue(new Error("response lost"));
    await compact(s);
    await new ContextHandoff(s.ports).step(oldId);
    expect(s.ports.startSummary).toHaveBeenCalledTimes(1);
    expect(s.row().phase).toBe("unknown");
  });

  it("keeps an unknown create result from creating a second conversation", async () => {
    const s = setup(); await compact(s); summary(s);
    vi.mocked(s.ports.create).mockRejectedValue(new Error("response lost"));
    await s.engine.step(oldId); await new ContextHandoff(s.ports).step(oldId);
    expect(s.ports.create).toHaveBeenCalledTimes(1);
    expect(s.ports.startContinuation).not.toHaveBeenCalled();
  });

  it("refuses oversized or malformed handoffs without silently truncating them", async () => {
    const s = setup(); await compact(s); summary(s); s.snapshot.message = JSON.stringify({ status: "continue", summary: "x".repeat(12001) });
    await s.engine.step(oldId);
    expect(s.ports.create).not.toHaveBeenCalled();
    expect(s.row().phase).toBe("failed");
  });

  it("honors disabling during an in-flight handoff", async () => {
    const s = setup(); await compact(s); summary(s);
    vi.mocked(s.ports.open).mockImplementation(async () => { s.disable(); });
    await s.engine.step(oldId);
    expect(s.ports.startContinuation).not.toHaveBeenCalled();
  });

  it("passes completed/blocked summaries with an explicit instruction to wait", async () => {
    const s = setup(); await compact(s); summary(s, "complete");
    await s.engine.step(oldId);
    expect(s.ports.startContinuation).toHaveBeenCalledWith(newId, expect.stringContaining("等待用户"), s.snapshot.settings);
  });

  it("freezes independently extracted user corrections before summary and retains them across a reload", async () => {
    const s = setup();
    Object.assign(s.snapshot, { recentUserMessages: [{ logPath: s.snapshot.logPath, sourceLine: 12, text: "不要另加 token，复用原认证" }] });
    await compact(s);
    expect(s.row()).toMatchObject({ recentUserMessages: [{ sourceLine: 12, text: "不要另加 token，复用原认证" }] });
    Object.assign(s.snapshot, { recentUserMessages: [] }); summary(s);
    s.snapshot.message = JSON.stringify({ status: "continue", summary: "先前助手建议新增 token；是否符合用户要求尚未核实" });
    await new ContextHandoff(s.ports).step(oldId);
    const prompt = vi.mocked(s.ports.startContinuation).mock.calls[0]?.[1] ?? "";
    expect(prompt).toContain("不要另加 token，复用原认证"); expect(prompt).toContain('"sourceLine": 12');
    expect(prompt.indexOf("不要另加 token")).toBeLessThan(prompt.indexOf("先前助手建议"));
  });

  it("redacts credentials returned by the summary before persistence and continuation", async () => {
    const s = setup(); await compact(s); summary(s);
    s.snapshot.message = JSON.stringify({ status: "continue", summary: '已修改现有入口；token="demo-summary-credential"；尚未验证GUI，接下来核对diff' });
    await s.engine.step(oldId);
    expect(JSON.stringify(s.row())).not.toContain("demo-summary-credential");
    const prompt = vi.mocked(s.ports.startContinuation).mock.calls[0]?.[1] ?? "";
    expect(prompt).not.toContain("demo-summary-credential"); expect(prompt).toContain("尚未验证GUI");
  });
});
