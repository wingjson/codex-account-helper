import { it, expect, vi } from "vitest";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
vi.mock("vscode", () => ({
  workspace: { workspaceFolders: [] },
  window: { tabGroups: { all: [] } },
}));
vi.mock("../src/services/codexNativeSessionStatus", () => ({
  readNativeCodexSessionRunning: async () => false,
}));
import { readSessionState } from "../src/sessions";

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
