import { it, expect, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { atomicJson, readJson } from "../src/coordination";
import type { RecoveryRecord } from "../src/models";
const ports = vi.hoisted(() => ({ discover: vi.fn(), state: vi.fn() }));
vi.mock("../src/sessions", () => ({
  discoverSessionIds: ports.discover,
  readSessionState: ports.state,
  openSession: vi.fn(),
  continueSession: vi.fn(),
}));
import { Recovery } from "../src/recovery";

it("坏掉的旧日志不阻塞有效任务入队，近期额度打断任务也能补入队", async () => {
  const directory = await mkdtemp(join(tmpdir(), "helper-capture-"));
  const file = join(directory, "recovery.json");
  const store = {
    directory,
    recovery: async () => readJson<RecoveryRecord[]>(file, []),
    saveRecovery: async (_workspace: string, items: RecoveryRecord[]) =>
      atomicJson(file, items),
  };
  ports.discover.mockResolvedValue([
    "running",
    "missing",
    "quota-now",
    "quota-old",
  ]);
  ports.state.mockImplementation(async (id: string) => {
    if (id === "missing") throw new Error("missing log");
    return id === "running"
      ? { running: true, outcome: "active", turnId: "t" }
      : {
          running: false,
          outcome: "interrupted",
          turnId: "q",
          quotaLimited: true,
          quotaLimitedAt: id === "quota-now" ? Date.now() : Date.now() - 3600000,
          lastEventAt: id === "quota-now" ? Date.now() : Date.now() - 3600000,
        };
  });
  try {
    const recovery = new Recovery(store, "test", () => undefined);
    await recovery.capture();
    expect((await store.recovery()).map((item) => item.id).sort()).toEqual([
      "quota-now",
      "running",
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("后台捕获尚未落盘时，切号触发的再次捕获必须等待同一轮完成", async () => {
  const directory = await mkdtemp(join(tmpdir(), "helper-capture-"));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const saved: RecoveryRecord[] = [];
  ports.discover.mockResolvedValue(["running"]);
  ports.state.mockImplementation(async () => {
    await gate;
    return { running: true, outcome: "active", turnId: "t" };
  });
  const store = {
    directory,
    recovery: async () => [...saved],
    saveRecovery: async (_workspace: string, items: RecoveryRecord[]) => {
      saved.splice(0, saved.length, ...items);
    },
  };
  try {
    const recovery = new Recovery(store, "test", () => undefined);
    const first = recovery.capture();
    await new Promise((resolve) => setTimeout(resolve, 10));
    let joined = false;
    const second = recovery.capture().then(() => {
      joined = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(joined).toBe(false);
    release();
    await Promise.all([first, second]);
    expect(saved.map((item) => item.id)).toEqual(["running"]);
  } finally {
    release();
    await rm(directory, { recursive: true, force: true });
  }
});

it("只报告当前窗口近期可恢复的明确额度错误时刻，忽略普通事件更新时间", async () => {
  const directory = await mkdtemp(join(tmpdir(), "helper-capture-signal-"));
  const at = Date.now() - 10000;
  let saved: RecoveryRecord[] = [];
  const states = {
    fresh: { outcome: "interrupted", quotaLimited: true, quotaLimitedAt: at, lastEventAt: at + 5000, turnId: "fresh-turn" },
    old: { outcome: "interrupted", quotaLimited: true, quotaLimitedAt: at - 3600000, lastEventAt: at + 6000, turnId: "old-turn" },
    sending: { outcome: "interrupted", quotaLimited: true, quotaLimitedAt: at + 2000, turnId: "sending-turn" },
    completed: { outcome: "completed", quotaLimited: true, quotaLimitedAt: at + 3000 },
  };
  ports.discover.mockResolvedValue(Object.keys(states));
  ports.state.mockImplementation(async (id: keyof typeof states) => states[id]);
  saved = [{ id: "sending", workspace: "signal", phase: "sending" }];
  const store = { directory, recovery: async () => saved,
    saveRecovery: async (_key: string, items: RecoveryRecord[]) => { saved = items; } };
  try {
    expect(await new Recovery(store, "signal", () => undefined).capture()).toBe(at);
    expect(saved.find(item => item.id === "fresh")?.phase).toBe("pending");
    expect(saved.find(item => item.id === "sending")?.phase).toBe("sending");
    expect(saved.some(item => item.id === "old")).toBe(false);
  } finally {
    if (!directory.startsWith(join(tmpdir(), "helper-capture-signal-"))) throw new Error("Unsafe test cleanup");
    await rm(directory, { recursive: true, force: true });
  }
});
