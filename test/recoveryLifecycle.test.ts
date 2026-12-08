import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { RecoveryRecord, SessionState } from "../src/models";
const ports = vi.hoisted(() => ({ discover: vi.fn(), state: vi.fn(), ready: vi.fn(), pause: vi.fn(), resume: vi.fn() }));
vi.mock("../src/sessions", () => ({ codexHome: () => "fixture-home", discoverSessionIds: ports.discover,
  readSessionState: ports.state, sessionReady: ports.ready, pauseSession: ports.pause, continueSession: ports.resume }));
import { NativeTurnNotSent } from "../src/services/codexNativeSessionStatus";
import { Recovery } from "../src/recovery";

let directory: string, saved: RecoveryRecord[], state: SessionState;
let recovery: Recovery;
beforeEach(async () => {
  vi.clearAllMocks();
  directory = await mkdtemp(join(tmpdir(), "helper-recovery-cycle-"));
  saved = []; state = {outcome: "active", running: true, turnId: "old-turn"};
  ports.discover.mockResolvedValue(["source"]);
  ports.state.mockImplementation(async () => state);
  ports.ready.mockResolvedValue(undefined);
  ports.pause.mockImplementation(async () => {state = {...state, outcome: "stopped", running: false}; return true;});
  ports.resume.mockImplementation(async (_id: string, _state: SessionState, accepted: (turn: string) => void) => {
    accepted("new-turn"); state = {...state, outcome: "active", running: true, turnId: "new-turn"}; return true;
  });
  recovery = new Recovery({directory, recovery: async () => saved,
    saveRecovery: async (_key, records) => {saved = records;}}, "window", () => undefined);
});
afterEach(async () => { await rm(directory, {recursive: true, force: true}); });

it("captures, pauses twice safely, and resumes exactly once after reload", async () => {
  await recovery.prepareReload();
  await recovery.prepareReload();
  expect(saved).toEqual([{id: "source", workspace: "window", turnId: "old-turn", phase: "pending",
    observedAt: expect.any(Number), pausedByHelper: true}]);
  expect(ports.pause).toHaveBeenCalledTimes(1);
  expect(await recovery.restore()).toBe(1);
  expect(await recovery.restore()).toBe(0);
  expect(ports.resume).toHaveBeenCalledTimes(1);
  expect(saved).toEqual([]);
});

it("remembers an instant ordinary reload without waiting for periodic capture", async () => {
  await recovery.captureStarted("source", "old-turn", Date.now());
  expect(ports.discover).not.toHaveBeenCalled();
  expect(await recovery.retryable()).toBe(true);
  state = {...state, running: false, outcome: "interrupted"};
  expect(await recovery.restore()).toBe(1);
  expect(await recovery.restore()).toBe(0);
  expect(ports.resume).toHaveBeenCalledTimes(1);
  expect(ports.pause).not.toHaveBeenCalled();
});

it("keeps the new checkpoint when an older poll returns late", async () => {
  let deliver!: (result: SessionState) => void;
  let reading!: () => void;
  const started = new Promise<void>(ready => {reading = ready;});
  ports.state.mockImplementationOnce(async () => {
    reading();
    return new Promise(resolve => {deliver = resolve;});
  });
  const observedAt = Date.now() + 1;
  const poll = recovery.capture();
  await started;
  await recovery.captureStarted("source", "new-turn", observedAt);
  deliver({running: false, outcome: "completed", turnId: "old-turn"});
  await poll;
  expect(saved).toEqual([{id: "source", workspace: "window", turnId: "new-turn", observedAt, phase: "pending"}]);
});

it("uses every saved dialog even when background discovery only saw one of the three", async () => {
  const ids = ["sidebar", "left", "right"];
  const paused = new Set<string>();
  ports.discover.mockResolvedValue(["sidebar"]);
  ports.state.mockImplementation(async (id: string) => ({running: !paused.has(id), turnId: id,
    outcome: paused.has(id) ? "stopped" : "active"}));
  ports.pause.mockImplementation(async (id: string) => {paused.add(id); return true;});
  await recovery.capture();
  await recovery.prepareReload(ids);
  expect([...paused]).toEqual(ids);
  expect(await recovery.restore()).toBe(3);
  expect(ports.resume.mock.calls.map(([id]) => id)).toEqual(ids);
});

it("keeps a definitely unsent continuation pending and resumes it once the window is ready", async () => {
  await recovery.prepareReload();
  ports.resume.mockRejectedValueOnce(new NativeTurnNotSent("owner loading"));
  await expect(recovery.restore()).rejects.toThrow(/保留/);
  expect(saved[0]?.phase).toBe("pending");
  expect(await recovery.restore()).toBe(1);
  expect(ports.resume).toHaveBeenCalledTimes(2);
  expect(saved).toEqual([]);
});

it("retains an unconfirmed send without replaying it", async () => {
  await recovery.prepareReload();
  ports.resume.mockRejectedValue(new Error("response lost"));
  await expect(recovery.restore()).rejects.toThrow(/未确认/);
  expect(saved[0]?.phase).toBe("sending");
  await expect(recovery.restore()).rejects.toThrow(/未确认/);
  expect(ports.resume).toHaveBeenCalledTimes(1);
});

it.each([
  [undefined, "visible-turn"],
  ["saved-turn", undefined],
  [undefined, undefined],
])("keeps the checkpoint when a turn ID is missing (%s, %s)", async (savedTurn, visibleTurn) => {
  saved = [{workspace: "window", id: "source", phase: "pending", turnId: savedTurn}];
  state = {running: false, outcome: "interrupted", turnId: visibleTurn};
  await expect(recovery.restore()).rejects.toThrow(/未确认/);
  expect(ports.resume).not.toHaveBeenCalled();
  expect(saved).toEqual([{workspace: "window", id: "source", phase: "pending", turnId: savedTurn}]);
});

it("keeps an uncertain send when the owner still reports the original turn running", async () => {
  const uncertain: RecoveryRecord = {workspace: "window", id: "source", turnId: "old-turn", phase: "sending"};
  saved = [uncertain];
  await expect(recovery.restore()).rejects.toThrow(/未确认/);
  await recovery.capture();
  state = {...state, running: false, outcome: "interrupted"};
  await expect(recovery.restore()).rejects.toThrow(/未确认/);
  expect(saved).toEqual([uncertain]);
  expect(ports.resume).not.toHaveBeenCalled();
});

it.each(["completed", "stopped", "paused"] as const)("does not resume a task the user %s", async outcome => {
  await recovery.capture();
  state = {...state, running: false, outcome};
  expect(await recovery.restore()).toBe(0);
  expect(ports.resume).not.toHaveBeenCalled();
  expect(saved).toEqual([]);
});

it("blocks reload when the official running state is unknown instead of silently forgetting an active task", async () => {
  state = {outcome: "active", turnId: "old-turn"};
  await expect(recovery.prepareReload()).rejects.toThrow(/停止切号/);
  expect(ports.pause).not.toHaveBeenCalled();
});

it("keeps a naturally completed task completed when it finishes just before the pause request", async () => {
  ports.pause.mockImplementation(async () => {state = {...state, running: false, outcome: "completed"}; return false;});
  await recovery.prepareReload();
  expect(saved).toEqual([]);
  expect(await recovery.restore()).toBe(0);
  expect(ports.resume).not.toHaveBeenCalled();
});

it("does not reload or forget a still-running task when its pause was definitely not sent", async () => {
  ports.pause.mockResolvedValue(false);
  await expect(recovery.prepareReload()).rejects.toThrow(/未确认暂停/);
  expect(saved[0]).toMatchObject({turnId: "old-turn", phase: "pending"});
});

it("blocks a second reload when the original pause remains unconfirmed and that turn is still running", async () => {
  ports.pause.mockRejectedValue(new Error("reply lost"));
  await expect(recovery.prepareReload()).rejects.toThrow(/未确认/);
  expect(saved[0]?.phase).toBe("sending");
  await expect(recovery.prepareReload()).rejects.toThrow(/停止本次切号/);
  expect(ports.pause).toHaveBeenCalledTimes(1);
});

it("captures a later officially confirmed active turn instead of replaying an older unknown send", async () => {
  saved = [{id: "source", workspace: "window", turnId: "older-turn", phase: "sending"}];
  await recovery.prepareReload();
  expect(saved[0]).toMatchObject({turnId: "old-turn", phase: "pending", pausedByHelper: true});
  expect(ports.pause).toHaveBeenCalledTimes(1);
  expect(ports.resume).not.toHaveBeenCalled();
});
