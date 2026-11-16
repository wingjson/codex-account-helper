import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { GrokAdapter } from "../src/agents/adapters/grok";
import { localTimeContext } from "../src/agents/localTimeContext";
import { workerRequest } from "./agentFixtures";
import type { Launcher } from "../src/agents/adapters/process";

const roots: string[] = [];
type WireMessage = { method: string; params: { cwd: string; sessionId?: string; _meta?: { rules?: string }; prompt?: { type: string; text: string }[] } };
const launch: Launcher = (_command, args, options) => spawn(process.execPath,
  [resolve("test/fixtures/grok-context-worker.cjs"), "grok", ...args], { ...options, stdio: "pipe" });

beforeEach(() => { vi.stubEnv("TZ", "Asia/Taipei"); });

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

/** Read only this owned fixture's ACP requests; no real provider or authentication is involved. */
async function messages(root: string): Promise<WireMessage[]> {
  return (await readFile(join(root, "grok-context-wire.jsonl"), "utf8")).trim().split("\n")
    .map((line: string) => JSON.parse(line) as WireMessage);
}

describe("local timezone Grok ACP context", () => {
  it.each([
    ["2026-01-15T02:00:00.000Z", "2026-01-15T10:00:00 GMT+08:00"],
    ["2026-07-15T02:00:00.000Z", "2026-07-15T10:00:00 GMT+08:00"],
    ["2026-11-01T05:30:00.000Z", "2026-11-01T13:30:00 GMT+08:00"],
    ["2026-11-01T06:30:00.000Z", "2026-11-01T14:30:00 GMT+08:00"],
  ])("converts UTC to the local timezone for %s", (instant, expected) => {
    expect(localTimeContext(new Date(instant))).toContain(expected);
  });
  it.each([false, true])("keeps the original prompt and exact selected session while supplying fresh local context, resume=%s", async resume => {
    const root = await mkdtemp(join(tmpdir(), "grok-newyork-"));
    roots.push(root);
    const originalPrompt = "READ_ONLY_DIAGNOSTIC: respect my explicit Europe/London request.";
    const request = workerRequest(root, "grok", "reviewer", originalPrompt);
    if (resume) request.resumeSession = "chosen-session";
    const before = Date.now();
    const handle = await new GrokAdapter(launch).start(request, () => undefined);
    expect((await handle.done).state).toBe("succeeded");
    const after = Date.now();
    const wire = await messages(root);
    const session = wire.find(message => message.method === (resume ? "session/load" : "session/new"));
    expect(session?.params.cwd).toBe(root);
    if (resume) expect(session?.params.sessionId).toBe("chosen-session");
    else expect(session?.params._meta?.rules).toContain("Default user time zone: Asia/Taipei");
    const prompt = wire.find(message => message.method === "session/prompt");
    expect(prompt?.params.prompt?.at(-1)).toEqual({ type: "text", text: originalPrompt });
    expect(request.run.prompt).toBe(originalPrompt);
    const context = prompt?.params.prompt?.[0]?.text ?? "";
    expect(context).toContain("Default user time zone: Asia/Taipei");
    expect(context).toContain("respect any explicit user request for another zone");
    const instant = /Reference UTC instant: ([^\n]+)/.exec(context)?.[1];
    expect(instant).toBeDefined();
    expect(Date.parse(instant ?? "")).toBeGreaterThanOrEqual(before);
    expect(Date.parse(instant ?? "")).toBeLessThanOrEqual(after);
  });
});
