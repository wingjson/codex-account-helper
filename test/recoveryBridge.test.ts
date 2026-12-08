import { beforeEach, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
const bridge = createRequire(import.meta.url)("../media/official-bridge.cjs");
const id = "aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb", file = process.platform === "win32" ? "C:/fixture/rollout.jsonl" : "/fixture/rollout.jsonl";
let handle: (request: Record<string, unknown>) => Promise<unknown>;
let running: boolean, turnId: string, turnStatus: string, visible: boolean, goalStatus: string;
let threadStatus: string | undefined;
let requests: {method: string; params: Record<string, unknown>}[];
let holds: number, resumedQueue: boolean;
let notify: (event: object) => void;
const captured = vi.fn();
let autoResume: boolean;
beforeEach(() => {
  running = true; turnId = "old-turn"; turnStatus = "inProgress"; visible = true; goalStatus = "active"; requests = [];
  threadStatus = undefined;
  holds = 0; resumedQueue = false;
  autoResume = true; captured.mockClear();
  let onResult: (response: object) => void;
  const view = {};
  const provider = {
    hostedManager: {manager: {getTurnCoordinator: () => ({
      deferAutomaticTurns() {holds++; return {unsubscribe() {holds--;}};},
      readMessages() {return [{id: "queued"}];},
      async resumeInterruptedQueuedMessages() {expect(holds).toBe(1); resumedQueue = true;},
    })}},
    sidebarViews: [{webview: view}], editorPanels: new Map(),
    handleMessage: (_view: object, _msg: object) => {},
    postMessageToWebview: (v: object, m: {requestId: string}) => provider.handleMessage(v,
      {type: "codex-helper-view-route", requestId: m.requestId, path: visible ? "/local/" + id : "/", composerReady: true}),
    codexMcpConnection: {
      registerProvider: (_name: string, listener: {onResult: typeof onResult; onNotification: typeof notify}) => {
        onResult = listener.onResult; notify = listener.onNotification; return {dispose() {}};
      },
      sendRequest: (_provider: string, requestId: string, method: string, params: Record<string, unknown>) => {
        requests.push({method, params});
        let result: object = {};
        if (method === "thread/read") result = {thread: {id, path: file, status: {type: threadStatus ?? (running ? "active" : "idle")}}};
        else if (method === "thread/turns/list") result = {data: [{id: turnId, status: turnStatus}]};
        else if (method === "turn/interrupt") {running = false; turnStatus = "interrupted";}
        else if (method === "thread/goal/get") result = {goal: {status: goalStatus}};
        else if (method === "thread/goal/set") goalStatus = String(params["status"]);
        else if (method === "turn/start") {running = true; turnId = "new-turn"; turnStatus = "inProgress"; result = {turn: {id: turnId}};}
        queueMicrotask(() => onResult({id: requestId, result}));
      },
    },
  };
  bridge.install(provider, {
    workspace: {getConfiguration: () => ({get: () => autoResume})},
    commands: {
      registerCommand: (_: string, fn: typeof handle) => {handle = fn; return {dispose() {}};},
      executeCommand: captured,
    },
  }, {subscriptions: []});
});

const request = (action: string, extra: Record<string, unknown> = {}) => handle({action, id, expectedTurnId: "old-turn", rolloutPath: file, ...extra});

it("observes the first native start before asking the server for status", () => {
  notify({method: "turn/started", params: {threadId: id, turn: {id: turnId}}});
  expect(captured).toHaveBeenCalledExactlyOnceWith("codexAccountHelper.captureStarted", id, turnId, expect.any(Number));
  expect(requests).toEqual([]);
  autoResume = false;
  notify({method: "turn/started", params: {threadId: id, turn: {id: "disabled"}}});
  expect(captured).toHaveBeenCalledOnce();
});

it("recognizes the failed turn on a loaded systemError thread and resumes it once", async () => {
  threadStatus = "systemError";
  expect(await request("context-thread-status")).toBeUndefined();
  expect(await request("recovery-thread-status")).toBeUndefined();
  turnStatus = "failed";
  expect(await request("context-thread-status")).toEqual({id, path: file, running: false});
  expect(await request("recovery-thread-status")).toEqual({id, path: file, running: false, turnId, turnStatus});
  expect(await request("resume-recovery-turn")).toEqual({turn: {id: "new-turn"}});
  expect(await request("resume-recovery-turn")).toEqual({notSent: true});
  expect(requests.filter(item => item.method === "turn/start")).toHaveLength(1);
});

it("checks unloaded history only for the exact terminal turn and never grants write readiness", async () => {
  threadStatus = "notLoaded";
  const original = {terminalTurnId: turnId};
  expect(await request("recovery-thread-status", original)).toBeUndefined();
  turnStatus = "failed";
  expect(await request("recovery-thread-status", {terminalTurnId: "older"})).toBeUndefined();
  expect(await request("recovery-thread-status", original)).toEqual({id, path: file, running: false, turnId, turnStatus, historyOnly: true});
  expect(await request("context-thread-status")).toBeUndefined();
  expect(await request("resume-recovery-turn", original)).toEqual({notSent: true});
  expect(requests.some(item => item.method === "turn/start")).toBe(false);
});

it("keeps queued followups deferred through the resumed turn and releases exactly once when it finishes", async () => {
  await request("pause-recovery-turn");
  expect(holds).toBe(1);
  const completed = (turn: string) => notify({method: "turn/completed", params: {threadId: id, turn: {id: turn, status: "completed"}}});
  completed("old-turn");
  await request("resume-recovery-turn");
  expect(resumedQueue).toBe(false);
  completed("another-turn");
  expect(holds).toBe(1);
  completed("new-turn");
  completed("new-turn");
  await vi.waitFor(() => expect(holds).toBe(0));
  expect(resumedQueue).toBe(true);
});

it("leaves followups paused when the user stops the resumed task", async () => {
  await request("pause-recovery-turn");
  await request("resume-recovery-turn");
  notify({method: "turn/completed", params: {threadId: id, turn: {id: "new-turn", status: "interrupted"}}});
  expect(holds).toBe(0);
  expect(resumedQueue).toBe(false);
});

it("uses current official RPCs for the exact original turn and a single fixed continuation", async () => {
  expect(await request("recovery-thread-status")).toEqual({id, path: file, running: true, turnId: "old-turn", turnStatus: "inProgress"});
  expect(await request("pause-recovery-turn")).toEqual({paused: true, settled: false});
  expect(await request("resume-recovery-turn")).toEqual({turn: {id: "new-turn"}});
  expect(await request("resume-recovery-turn")).toEqual({notSent: true});
  expect(requests.filter(x => x.method === "turn/interrupt").map(x => x.params)).toEqual([{threadId: id, turnId: "old-turn"}]);
  expect(requests.filter(x => x.method === "turn/start").map(x => x.params)).toEqual([
    {threadId: id, input: [{type: "text", text: bridge.recoveryPrompt, text_elements: []}]},
  ]);
});

it.each(["other-turn", "other-path", "completed", "no-page", "still-running"])("sends nothing when preflight is %s", async reason => {
  running = reason === "still-running"; turnStatus = reason === "completed" ? "completed" : "interrupted";
  if (reason === "other-turn") turnId = "another-turn";
  if (reason === "no-page") visible = false;
  expect(await request("resume-recovery-turn", reason === "other-path" ? {rolloutPath: file + ".other"} : {})).toEqual({notSent: true});
  expect(requests.filter(x => ["turn/start", "turn/interrupt"].includes(x.method))).toEqual([]);
});

it("pauses an active goal with its turn and reactivates it only for a confirmed helper continuation", async () => {
  await request("pause-recovery-turn", {pauseGoal: true});
  expect(goalStatus).toBe("paused");
  await request("resume-recovery-turn", {resumeGoal: true});
  expect(goalStatus).toBe("active");
  expect(requests.findLast(x => x.method === "turn/start")?.params["input"]).toEqual([]);
});
