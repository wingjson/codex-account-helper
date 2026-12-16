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

it("includes other workspaces in history but keeps recovery scoped even after forty newer conversations elsewhere", async () => {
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
    expect(await recentSessions("workspace", 40)).toEqual([{ id, title: "kept", description: "时间未知" }]);
    const history = await recentSessions("all");
    expect(history).toHaveLength(42);
    expect(history[0]?.title).toBe("other");
    expect(history.at(-1)?.title).toBe("kept");
  } finally {
    roots.mockRestore(); vi.unstubAllEnvs(); db.close(); await rm(directory, { recursive: true, force: true });
  }
});

it("lists named chats in activity order without worker rows or handoff prompts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "helper-named-history-"));
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
  const db = new DatabaseSync(join(directory, "state_5.sqlite"));
  const id = (n: number) => `11111111-2222-3333-4444-${String(n).padStart(12, "0")}`;
  const title = "2026-01-09 续接 1 · 整理示例数据";
  const prompt = `接续原 Codex 对话 ${id(2)} 的任务。这是全新对话，携带用户引文和交接摘要。\n不该出现在列表里的内容`;
  try {
    vi.stubEnv("CODEX_HOME", directory);
    db.exec("CREATE TABLE threads(id TEXT PRIMARY KEY, cwd TEXT, title TEXT, name TEXT, archived INTEGER, updated_at INTEGER, recency_at_ms INTEGER, source TEXT, thread_source TEXT)");
    const insert = db.prepare("INSERT INTO threads VALUES(?,?,?,?,0,?,?,?,?)");
    insert.run(id(1), directory, prompt, title, 2, 200000, "vscode", null);
    insert.run(id(2), directory, "第一条消息", "整理示例数据", 300, 100000, "vscode", "user");
    insert.run(id(3), directory, "旧会话\n附加内容", "  ", 80, null, "cli", null);
    insert.run(id(4), directory, "", null, 500, null, '{"subagent":{"thread_spawn":{}}}', null);
    insert.run(id(5), directory, "后台审查", "审查", 500, null, "vscode", "guardian_review");
    insert.run(id(6), directory, "后台命令", null, 500, null, "exec", "user");
    insert.run(id(7), directory, "第一条消息", "整理示例数据", 500, null, "subagent", "subagent");
    insert.run(id(8), directory, prompt, null, 50, null, "vscode", "user");
    insert.run(id(9), directory, "", null, 40, null, "vscode", "user");
    expect(await recentSessions("all")).toEqual([
      { id: id(1), title, description: expect.stringMatching(/\d{2}:\d{2}/) },
      { id: id(2), title: "整理示例数据", description: expect.stringMatching(/\d{2}:\d{2}/) },
      { id: id(3), title: "旧会话", description: expect.stringMatching(/\d{2}:\d{2}/) },
      { id: id(8), title: "续接对话", description: expect.stringMatching(/\d{2}:\d{2}/) },
      { id: id(9), title: "未命名对话", description: expect.stringMatching(/\d{2}:\d{2}/) },
    ]);
  } finally {
    vi.unstubAllEnvs(); db.close(); await rm(directory, {recursive: true, force: true});
  }
});

it("sorts by the activity shown after each title, independent of handoff dates and metadata edits", async () => {
  const directory = await mkdtemp(join(tmpdir(), "helper-activity-"));
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
  const db = new DatabaseSync(join(directory, "state_5.sqlite"));
  const now = new Date(2026, 0, 10, 15, 0, 0).getTime();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const id = (n: number) => `11111111-2222-3333-4444-${String(n).padStart(12, "0")}`;
  try {
    vi.stubEnv("CODEX_HOME", directory);
    db.exec(`CREATE TABLE threads(id TEXT PRIMARY KEY, cwd TEXT, title TEXT, archived INTEGER,
      recency_at_ms INTEGER, recency_at INTEGER, updated_at_ms INTEGER, created_at INTEGER)`);
    const insert = db.prepare("INSERT INTO threads VALUES(?,?,?,0,?,?,?,?)");
    insert.run(id(1), directory, "2026-01-10 续接 1 · 上午任务", 0, now / 1000 - 10800, now, null);
    insert.run(id(2), directory, "早期任务", null, null, 0, now / 1000 - 86400);
    insert.run(id(3), directory, "2026-01-08 续接 3 · 下午任务", now - 900000, null, null, null);
    insert.run(id(4), directory, "最新任务", null, null, now - 1000, null);
    const chats = await recentSessions("all");
    expect(chats.map(chat => [chat.id, chat.description])).toEqual([
      [id(4), "刚刚 · 2026-01-10 14:59:59"],
      [id(3), "15m · 2026-01-10 14:45:00"],
      [id(1), "3h · 2026-01-10 12:00:00"],
      [id(2), "1d · 2026-01-09 15:00:00"],
    ]);
  } finally {
    clock.mockRestore(); vi.unstubAllEnvs(); db.close(); await rm(directory, {recursive: true, force: true});
  }
});

it("distinguishes repeated names and keeps older chats searchable beyond the restore picker limit", async () => {
  const directory = await mkdtemp(join(tmpdir(), "helper-duplicate-history-"));
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
  const db = new DatabaseSync(join(directory, "state_5.sqlite"));
  try {
    vi.stubEnv("CODEX_HOME", directory);
    db.exec("CREATE TABLE threads(id TEXT PRIMARY KEY, cwd TEXT, title TEXT, name TEXT, archived INTEGER, updated_at INTEGER)");
    const insert = db.prepare("INSERT INTO threads VALUES(?,?,?,?,0,?)");
    for (let i = 0; i < 51; i++) {
      insert.run(`11111111-2222-3333-4444-${String(i).padStart(12, "0")}`, directory, "", "同名任务", 1700000000 + Math.floor(i / 2));
    }
    const chats = await recentSessions("all");
    expect(chats).toHaveLength(51);
    expect(chats.every(chat => chat.title === "同名任务" && chat.description)).toBe(true);
    expect(new Set(chats.map(chat => chat.description)).size).toBe(51);
    expect(await recentSessions("workspace", 40)).toHaveLength(40);
  } finally {
    vi.unstubAllEnvs(); db.close(); await rm(directory, {recursive: true, force: true});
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
