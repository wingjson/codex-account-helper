import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { record } from "../../models";
import { claudeModels } from "./claudeModels";
import type { Capabilities, ToolProfile, WorkerAdapter, WorkerEvent, WorkerHandle, WorkerRequest } from "../contracts";
import { checkExecutable, diagnostic, event, field, jsonWorker, launch, metadata, type Launcher } from "./process";

/** 官方 Claude Code JSONL 接入；保留现有 provider/登录配置。 */
export class ClaudeAdapter implements WorkerAdapter {
  /** 输入可替换的进程边界，默认真实启动；无返回；不抛异常。 */
  constructor(private readonly launcher: Launcher = launch) {}

  /** 检查入口与本机模型别名；输入入口；返回元数据，不代表已认证；路径/配置错误传播。 */
  async probe(profile: ToolProfile): Promise<Capabilities> {
    await checkExecutable(profile.command);
    const data: unknown = JSON.parse(await readFile(join(homedir(), ".claude", "settings.json"), "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") {return "{}";}
      throw error;
    }));
    const env = record(record(data)?.["env"]);
    const help = await metadata(profile.command, ["--help"], process.cwd(), this.launcher);
    const effortFlag = help.match(/^[ \t]*--effort\s+<[^>]+>[^\r\n]*(?:\r?\n[ \t]+(?!-)[^\r\n]*)*/m)?.[0] ?? "";
    const cliEfforts = ["low", "medium", "high", "xhigh", "max"].filter(level => new RegExp("\\b" + level + "\\b").test(effortFlag));
    const models = claudeModels(cliEfforts);
    const host = field(env, "ANTHROPIC_BASE_URL");
    const provider = host ? new URL(host).hostname : "Claude Code";
    return { tool: "claude", command: profile.command, available: true, models, cliEfforts, reviewSupported: true,
      detail: "沿用 " + provider + "。强度来自本机 CLI，具体模型能否使用由服务商决定。" };
  }

  /** 运行或续接指定会话；输入任务快照和事件回调；返回句柄；参数/启动错误传播，认证错误进入 needs_input。 */
  async start(request: WorkerRequest, emit: (event: WorkerEvent) => void): Promise<WorkerHandle> {
    request.onPhase?.("preparing");
    const { binding, role } = request.run;
    if (binding.effort && !["low", "medium", "high", "xhigh", "max"].includes(binding.effort)) {throw new Error("Claude Code 不支持这个思考等级。");}
    const tools = role === "executor" ? "Read,Grep,Glob,Edit,Write,Bash,PowerShell" : role === "scriptExecutor" ? "Read,Grep,Glob,Bash,PowerShell" : "Read,Grep,Glob";
    const args = ["-p", "--output-format", "stream-json", "--verbose", "--tools", tools, "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--permission-mode", "dontAsk", "--permission-prompts", "none", "--allowedTools", tools, "--disallowedTools", "Agent,Task", "--append-system-prompt", "You are a delegated worker. Do not delegate or call the Codex team dispatcher. Stay within the task scope. Never commit, push, publish, or access credentials."];
    if (binding.model) {args.push("--model", binding.model);}
    if (binding.effort) {args.push("--effort", binding.effort);}
    if (request.resumeSession) {args.push("--resume", request.resumeSession);}
    return jsonWorker(request, args, (value, state) => {
      const item = record(value);
      const type = field(item, "type");
      if (type === "system" && field(item, "subtype") === "init") {
        const model = field(item, "model"), session = field(item, "session_id");
        if (model) {event(emit, "model", model);}
        if (session) {event(emit, "session", session);}
      }
      if (type === "assistant") {
        const content = record(item?.["message"])?.["content"];
        if (Array.isArray(content)) {for (const part of content) {
          const text = field(part, "text");
          if (text && field(part, "type") === "text") { state.text += text; event(emit, "text", text); }
        }}
      }
      if (type === "result") {
        const text = field(item, "result") ?? state.text;
        const denial = item?.["permission_denials"];
        const failed = item?.["is_error"] === true || (Array.isArray(denial) && denial.length > 0) || field(item, "subtype") !== "success";
        const blocked = failed && /auth|401|403|permission|denied|权限|认证/i.test(text + JSON.stringify(denial));
        const session = field(item, "session_id");
        if (session) {event(emit, "session", session);}
        event(emit, "usage", JSON.stringify({ usage: item?.["usage"], modelUsage: item?.["modelUsage"] }));
        state.terminal = { state: blocked ? "needs_input" : failed ? "failed" : "succeeded", text, reason: failed ? diagnostic(text || "Claude Code 调用未完成。") : "" };
      }
    }, this.launcher);
  }
}
