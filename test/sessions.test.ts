import { it, expect, vi } from "vitest";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
const windowPorts = vi.hoisted(() => ({ execute: vi.fn(), nativeReady: vi.fn(async () => false), nativeRunning: vi.fn(async (): Promise<boolean | undefined> => false) }));
vi.mock("vscode", () => ({
  commands: { executeCommand: windowPorts.execute },
  workspace: { get workspaceFolders() {return [];} },
  window: { tabGroups: { all: [] } },
}));
vi.mock("../src/services/codexNativeSessionStatus", () => ({
  readNativeCodexSessionRunning: windowPorts.nativeRunning,
  waitForNativeCodexSessionReady: windowPorts.nativeReady,
}));
import { readSessionState, recentSessions, sessionReady, sessionTitle } from "../src/sessions";
import * as vscode from "vscode";

it("keeps the workspace history visible even after forty newer conversations in another project", async () => {
  const directory = await mkdtemp(join(tmpdir(), "helper-history-"));
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
  const db = new DatabaseSync(join(directory, "state_5.sqlite"));
  const id = "11111111-2222-3333-4444-555555555555";
  const root = join(directory, "project");
  const roots = vi.spyOn(vscode.workspace, "workspaceFolders", "get");
  try {
    roots.mockReturnValue([{ uri: { fsPath: root } as vscode.Uri, name: "project", index: 0 }]);
    vi.stubEnv("CODEX_HOME", directory);
    db.exec("CREATE TABLE threads(id TEXT, cwd TEXT, title TEXT, archived INTEGER, updated_at INTEGER)");
    const insert = db.prepare("INSERT INTO threads VALUES(?,?,?,?,?)");
    insert.run(id, join(root, "child"), "kept", 0, 0);
    insert.run(id, root, "archived", 1, 200);
    for (let i = 1; i <= 41; i++) {insert.run(id, root + "-other", "other", 0, i);}
    expect(await recentSessions()).toEqual([{ id, title: "kept" }]);
  } finally {
    roots.mockRestore(); vi.unstubAllEnvs(); db.close(); await rm(directory, { recursive: true, force: true });
  }
});

it("checks the window again after loading instead of waiting forty seconds on the unavailable legacy channel", async () => {
  const id = "11111111-2222-3333-4444-555555555555";
  windowPorts.nativeReady.mockClear();
  windowPorts.execute.mockResolvedValueOnce(undefined).mockResolvedValue({id, path: "fixture", running: false});
  try {
    await sessionReady(id);
    expect(windowPorts.execute).toHaveBeenCalledTimes(2);
    expect(windowPorts.nativeReady).toHaveBeenCalledWith(expect.any(String), id, undefined, 400);
  } finally {windowPorts.execute.mockReset();}
});

it("captures the running turn through the current official window when its start event is outside the journal tail", async () => {
  const directory = await mkdtemp(join(tmpdir(), "helper-current-window-"));
  const id = "11111111-2222-3333-4444-555555555555";
  const journal = join(directory, "rollout.jsonl");
  await writeFile(journal, JSON.stringify({type: "event_msg", payload: {type: "task_started", turn_id: "current-turn"}}) + "\n" +
    JSON.stringify({type: "response_item", payload: {text: "x".repeat(3 * 1024 * 1024)}}) + "\n");
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
  const db = new DatabaseSync(join(directory, "state_5.sqlite"));
  db.exec("CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT, cwd TEXT, source TEXT, archived INTEGER)");
  db.prepare("INSERT INTO threads VALUES(?,?,?,?,?)").run(id, journal, directory, "vscode", 0);
  db.close();
  windowPorts.execute.mockResolvedValue({id, path: journal, running: true, turnId: "current-turn", turnStatus: "inProgress"});
  vi.stubEnv("CODEX_HOME", directory);
  try {
    expect(await readSessionState(id)).toMatchObject({running: true, outcome: "active", turnId: "current-turn"});
    expect(windowPorts.execute).toHaveBeenCalledWith("codexAccountHelper.bridge", {action: "recovery-thread-status", id});
  } finally {
    windowPorts.execute.mockReset(); vi.unstubAllEnvs();
    await rm(directory, {recursive: true, force: true});
  }
});

it("uses the official conversation name ahead of the first-message title", async () => {
  const directory = await mkdtemp(join(tmpdir(), "helper-session-name-"));
  const id = "11111111-2222-3333-4444-555555555555";
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
  const db = new DatabaseSync(join(directory, "state_5.sqlite"));
  db.exec("CREATE TABLE threads(id TEXT PRIMARY KEY, title TEXT, name TEXT)");
  db.prepare("INSERT INTO threads VALUES(?,?,?)").run(id, "First user message", "Original conversation name");
  vi.stubEnv("CODEX_HOME", directory);
  try {
    expect(await sessionTitle(id)).toBe("Original conversation name");
    db.prepare("UPDATE threads SET name = '' WHERE id = ?").run(id);
    expect(await sessionTitle(id)).toBe("First user message");
  } finally {vi.unstubAllEnvs(); db.close(); await rm(directory, {recursive:true,force:true});}
});

it("confirms a quota failure from matching unloaded history while rejecting conflicting evidence", async () => {
  const directory = await mkdtemp(join(tmpdir(), "helper-unloaded-quota-"));
  const id = "11111111-2222-3333-4444-555555555555";
  const journal = join(directory, "rollout.jsonl");
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
  const db = new DatabaseSync(join(directory, "state_5.sqlite"));
  vi.stubEnv("CODEX_HOME", directory);
  try {
    db.exec("CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT, cwd TEXT, source TEXT, archived INTEGER)");
    db.prepare("INSERT INTO threads VALUES(?,?,?,?,?)").run(id, journal, directory, "vscode", 0);
    await writeFile(journal, JSON.stringify({type: "event_msg", timestamp: new Date().toISOString(),
      payload: {type: "task_complete", turn_id: "old-turn", error: {codex_error_info: "usage_limit_exceeded"}}}));
    const failed = {id, path: journal, historyOnly: true, running: false, turnId: "old-turn", turnStatus: "failed"};
    windowPorts.nativeRunning.mockResolvedValueOnce(undefined);
    windowPorts.execute.mockResolvedValue(failed);
    expect(await readSessionState(id)).toMatchObject({outcome: "interrupted", running: false, quotaLimited: true, turnId: "old-turn"});
    windowPorts.nativeRunning.mockResolvedValueOnce(true);
    expect(await readSessionState(id)).toMatchObject({outcome: "unknown"});
    windowPorts.execute.mockResolvedValue({...failed, turnStatus: "completed"});
    expect(await readSessionState(id)).toMatchObject({outcome: "unknown"});
  } finally {
    vi.unstubAllEnvs(); windowPorts.execute.mockReset(); db.close();
    await rm(directory, {recursive: true, force: true});
  }
});

it("waits for the window and the journal to agree after restart before treating an old turn as interrupted", async () => {
  const directory = await mkdtemp(join(tmpdir(), "helper-restart-turns-"));
  const id = "11111111-2222-3333-4444-555555555555";
  const journal = join(directory, "rollout.jsonl");
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
  const db = new DatabaseSync(join(directory, "state_5.sqlite"));
  vi.stubEnv("CODEX_HOME", directory);
  try {
    db.exec("CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT, cwd TEXT, source TEXT, archived INTEGER)");
    db.prepare("INSERT INTO threads VALUES(?,?,?,?,?)").run(id, journal, directory, "vscode", 0);
    await writeFile(journal, JSON.stringify({type: "event_msg", payload: {type: "task_complete", turn_id: "later-turn"}}));
    windowPorts.execute.mockResolvedValue({id, path: journal, running: false, turnId: "old-turn", turnStatus: "failed"});
    const disputed = await readSessionState(id);
    expect(disputed.outcome).toBe("unknown");
    expect(disputed.turnId).toBeUndefined();
    expect(disputed.running).toBeUndefined();
    windowPorts.execute.mockResolvedValue({id, path: journal, running: false, turnId: "later-turn", turnStatus: "completed"});
    expect(await readSessionState(id)).toMatchObject({outcome: "completed", turnId: "later-turn"});

    const started = JSON.stringify({type: "event_msg", payload: {type: "task_started", turn_id: "later-turn"}});
    windowPorts.execute.mockResolvedValue({id, path: journal, running: false, turnId: "later-turn", turnStatus: "interrupted"});
    await writeFile(journal, started);
    expect(await readSessionState(id)).toMatchObject({outcome: "interrupted", running: false, turnId: "later-turn"});
    const stopped = JSON.stringify({type: "event_msg", payload: {type: "turn_aborted", turn_id: "later-turn", reason: "interrupted"}});
    await writeFile(journal, started + "\n" + stopped);
    expect(await readSessionState(id)).toMatchObject({outcome: "stopped", running: false, turnId: "later-turn"});
  } finally {
    db.close();
    windowPorts.execute.mockReset();
    vi.unstubAllEnvs();
    await rm(directory, {recursive: true, force: true});
  }
});

it("官方新建数据库的核心字段足以核对原会话，不依赖其他客户端附加列", async () => {
  const directory = await mkdtemp(join(tmpdir(), "helper-official-db-"));
  const id = "11111111-2222-3333-4444-555555555555";
  const journal = join(directory, "rollout.jsonl");
  await writeFile(
    journal,
    JSON.stringify({
      type: "event_msg",
      payload: { type: "task_complete", turn_id: "known-turn" },
    }) + "\n",
  );
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
  const db = new DatabaseSync(join(directory, "state_5.sqlite"));
  db.exec(
    "CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT, cwd TEXT, source TEXT, archived INTEGER)",
  );
  db.prepare("INSERT INTO threads VALUES(?,?,?,?,?)").run(
    id,
    journal,
    directory,
    "exec",
    0,
  );
  db.close();
  vi.stubEnv("CODEX_HOME", directory);
  try {
    const state = await readSessionState(id);
    expect(state.outcome).toBe("completed");
    expect(state.turnId).toBe("known-turn");
  } finally {
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
});
