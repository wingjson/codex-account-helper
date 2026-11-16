import { afterEach, expect, it } from "vitest";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ContextJournal } from "../src/contextJournal";
import { redactHandoffText, summaryPrompt } from "../src/contextHandoff";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) { await rm(root, { recursive: true, force: true }); } });
const context = { turn_id: "turn-one", cwd: "E:/project", model: "model-x", effort: "none", approval_policy: "never", sandbox_policy: { type: "workspace-write", writable_roots: ["E:/project", "E:/data"], network_access: false, exclude_tmpdir_env_var: true }, disabled_plugin_ids: ["disabled"], approvals_reviewer: "auto_review", permission_profile: { type: "disabled" } };
const line = (type: string, payload: object) => JSON.stringify({ type, payload }) + "\n";
async function setup(text: string) {
  const home = await mkdtemp(join(tmpdir(), "context-journal-")); roots.push(home);
  const file = join(home, "rollout.jsonl"); await writeFile(file, text);
  return { home, file, reader: new ContextJournal(home) };
}
it("reads completed compactions and preserves settings including thinking disabled and extra writable roots", async () => {
  const s = await setup(line("session_meta", { model_provider: "provider-x" }) + line("turn_context", context) + line("compacted", { message: "", replacement_history: [{ type: "compaction", encrypted_content: "opaque" }] }));
  const read = await s.reader.read(s.file);
  expect(read).toMatchObject({ caughtUp: true, compaction: 1, compactionTurnId: "turn-one", settings: { model: "model-x", effort: "none", modelProvider: "provider-x", sandboxPolicy: { type: "workspaceWrite", writableRoots: ["E:/project", "E:/data"], networkAccess: false, excludeTmpdirEnvVar: true } } });
});
it("holds incomplete UTF-8 lines and resumes without counting a compaction twice", async () => {
  const s = await setup(line("turn_context", context));
  await s.reader.read(s.file);
  const bytes = Buffer.from(line("compacted", { message: "交接摘要" }));
  const cut = bytes.indexOf(Buffer.from("交")) + 1;
  await appendFile(s.file, bytes.subarray(0, cut));
  expect(await s.reader.read(s.file)).toMatchObject({ caughtUp: false, compaction: 0 });
  await appendFile(s.file, bytes.subarray(cut));
  expect(await s.reader.read(s.file)).toMatchObject({ caughtUp: true, compaction: 1 });
  expect(await s.reader.read(s.file)).toMatchObject({ caughtUp: true, compaction: 1 });
});
it("does not use another turn's last response as the summary", async () => {
  const s = await setup(line("turn_context", context) + line("event_msg", { type: "task_complete", turn_id: "different", last_agent_message: "wrong" }));
  expect((await s.reader.read(s.file)).message).toBeUndefined();
  await appendFile(s.file, line("event_msg", { type: "task_complete", turn_id: "turn-one", last_agent_message: "correct" }));
  expect((await s.reader.read(s.file)).message).toBe("correct");
});
it("refuses unrepresentable named permissions instead of broadening them", async () => {
  const s = await setup(line("turn_context", { ...context, permission_profile: { type: "named", name: "limited" } }));
  expect((await s.reader.read(s.file)).settings).toBeUndefined();
});
it("does not turn an original planning-only conversation into execution mode", async () => {
  const s = await setup(line("turn_context", { ...context, collaboration_mode: { mode: "plan", settings: { model: "model-x", reasoning_effort: "none", developer_instructions: null } } }));
  expect((await s.reader.read(s.file)).settings).toBeUndefined();
});
it("refuses journals outside the official home and detects truncation", async () => {
  const s = await setup(line("turn_context", context)); const outside = await setup("\n");
  await expect(s.reader.read(outside.file)).rejects.toThrow(/目录/);
  await s.reader.read(s.file); await writeFile(s.file, "\n");
  await expect(s.reader.read(s.file)).rejects.toThrow(/变化|截断/);
});
it("keeps a corrupt journal rejected on every tick instead of skipping remaining events", async () => {
  const s = await setup(line("turn_context", context) + "not valid JSON\n" + line("compacted", {}));
  await expect(s.reader.read(s.file)).rejects.toThrow(/核对/);
  await expect(s.reader.read(s.file)).rejects.toThrow(/核对/);
});
it("rejects an oversized complete line when its newline arrives in a later chunk", async () => {
  const s = await setup(line("turn_context", context) + line("event_msg", { type: "user_message", message: "x".repeat(17 * 1024 * 1024) }));
  await expect((async () => { for (let i = 0; i < 10; i++) {await s.reader.read(s.file);} })()).rejects.toThrow(/单行/);
  await expect(s.reader.read(s.file)).rejects.toThrow(/核对/);
});

it("keeps actual user corrections and their source lines without treating assistant claims as requirements", async () => {
  const s = await setup(line("turn_context", context) + line("event_msg", { type: "user_message", message: "给邮件加独立发送方法" }) + line("response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text: "我会增加通知队列和新的 token" }] }) + line("event_msg", { type: "user_message", message: "不要通知队列和新的 token，复用原来的认证" }));
  expect(await s.reader.read(s.file)).toMatchObject({ recentUserMessages: [
    { sourceLine: 2, text: "给邮件加独立发送方法" },
    { sourceLine: 4, text: "不要通知队列和新的 token，复用原来的认证" },
  ] });
});

it("filters complete injected blocks while retaining real instructions after them and normal AGENTS requests", async () => {
  const instructions = "# AGENTS.md instructions for E:/project\n<INSTRUCTIONS>machine rules</INSTRUCTIONS>\n只改宽度，不要动其他样式";
  const s = await setup(line("turn_context", context) + line("event_msg", { type: "user_message", message: "请修改 AGENTS.md 的项目规则" }) + line("event_msg", { type: "user_message", message: instructions }) + line("event_msg", { type: "user_message", message: "<environment_context>machine data</environment_context>" }) + line("event_msg", { type: "user_message", message: summaryPrompt }) + line("event_msg", { type: "user_message", message: "接续原 Codex 对话 aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb 的任务。这是全新对话，只携带以下交接摘要。\n助手的总结" }) + line("event_msg", { type: "user_message", message: "继续刚才因切换账号而中断的任务。先核对已有进度，仅完成尚未完成的部分。" }));
  expect(await s.reader.read(s.file)).toMatchObject({ recentUserMessages: [
    { text: "请修改 AGENTS.md 的项目规则", sourceLine: 2 },
    { text: "只改宽度，不要动其他样式", sourceLine: 3 },
  ], lastUserMessage: "继续刚才因切换账号而中断的任务。先核对已有进度，仅完成尚未完成的部分。" });
});

it("redacts credentials from retained quotes while preserving progress identifiers and token budgets", async () => {
  const message = '复用认证，max_tokens=81920，taskId=aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb\nAuthorization: Bearer demo-access-credential\nCookie: sid=demo-cookie; other=secret-cookie\n{"token":"demo-service-credential","cursor_secret":"demo-cursor-credential","password":"demo-password"}\n密钥: sk-demosecretcredential123456789\nJWT=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJkZW1vIn0.signature\n-----BEGIN PRIVATE KEY-----\nDEMO_PRIVATE_CONTENT\n-----END PRIVATE KEY-----\n不要新增单独认证';
  const s = await setup(line("turn_context", context) + line("event_msg", { type: "user_message", message }));
  const read = await s.reader.read(s.file); expect(read).toHaveProperty("recentUserMessages");
  const quotes = JSON.stringify(read.recentUserMessages);
  for (const secret of ["demo-access-credential", "demo-cookie", "secret-cookie", "demo-service-credential", "demo-cursor-credential", "demo-password", "sk-demosecretcredential123456789", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJkZW1vIn0.signature", "DEMO_PRIVATE_CONTENT"]) expect(quotes).not.toContain(secret);
  expect(quotes).toContain("max_tokens=81920"); expect(quotes).toContain("aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb"); expect(quotes).toContain("不要新增单独认证");
  expect(read.lastUserMessage).toBe(message);
});

it("bounds recent quotes and marks omitted long content while retaining the last correction", async () => {
  const s = await setup(line("turn_context", context) + Array.from({ length: 9 }, (_, index) => line("event_msg", { type: "user_message", message: `要求-${index}` })).join(""));
  const first = await s.reader.read(s.file); expect(first).toHaveProperty("recentUserMessages");
  expect(first.recentUserMessages.map(message => message.text)).toEqual(["要求-3", "要求-4", "要求-5", "要求-6", "要求-7", "要求-8"]);
  await appendFile(s.file, line("event_msg", { type: "user_message", message: "只改现有入口：" + "详细要求".repeat(1000) + "最后纠正：不要另造 token" }));
  const second = await s.reader.read(s.file), quote = second.recentUserMessages.at(-1)!;
  expect(quote.text.length).toBeLessThanOrEqual(1600); expect(quote.text).toContain("省略"); expect(quote.text).toContain("只改现有入口"); expect(quote.text).toContain("最后纠正：不要另造 token"); expect(quote.sourceLine).toBe(11);
  expect(quote.logPath).toBe(s.file);
});

it("keeps credential redaction stable when a quote is inherited repeatedly", () => {
  const once = redactHandoffText('token="demo-credential"; secret="demo-secret"');
  expect(once).toBe("token=[已隐藏]; secret=[已隐藏]");
  expect(redactHandoffText(once)).toBe(once);
});

it("removes attributed or trailing machine blocks from user quotes", async () => {
  const s = await setup(line("turn_context", context) + line("event_msg", { type: "user_message", message: '只改宽度\n<environment_context>machine data</environment_context>' }) + line("event_msg", { type: "user_message", message: '<subagent_notification agent_id="fixture">assistant says done</subagent_notification>' }));
  expect(await s.reader.read(s.file)).toMatchObject({ recentUserMessages: [{ sourceLine: 2, text: "只改宽度" }] });
});

it("redacts escaped quoted credentials and inline Basic authorization", () => {
  const password = JSON.stringify({ password: 'demo-escaped"SECRET_SUFFIX' });
  const sanitized = redactHandoffText(password + '\n请求头 Authorization: Basic FAKE_BASE64_CREDENTIAL\n复用原认证');
  expect(sanitized).not.toContain("SECRET_SUFFIX"); expect(sanitized).not.toContain("FAKE_BASE64_CREDENTIAL"); expect(sanitized).toContain("复用原认证");
});

it("redacts the entire JWT including a base64url signature ending in a hyphen", () => {
  expect(redactHandoffText("JWT=eyJ-header.payload.signature-")).toBe("JWT=[已隐藏]");
});
