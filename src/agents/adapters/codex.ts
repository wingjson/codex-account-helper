import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { record } from "../../models";
import type { Capabilities, ToolProfile, WorkerAdapter, WorkerEvent, WorkerHandle, WorkerRequest } from "../contracts";
import { checkExecutable, diagnostic, event, field, jsonWorker, launch, metadata, type Launcher } from "./process";

/** 官方 Codex exec 接入；执行者与主对话共享认证但使用独立线程。 */
export class CodexAdapter implements WorkerAdapter {
  /** 输入进程边界，默认真实启动；无返回；不抛异常。 */
  constructor(private readonly launcher: Launcher = launch) {}

  /** 读取本机入口及模型能力缓存；输入入口/home；返回缓存元数据；损坏配置/文件错误传播。 */
  async probe(profile: ToolProfile): Promise<Capabilities> {
    await checkExecutable(profile.command);
    const value: unknown = JSON.parse(await readFile(join(profile.codexHome ?? process.env["CODEX_HOME"] ?? join(homedir(), ".codex"), "models_cache.json"), "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") {return "{}";}
      throw error;
    }));
    const entries = record(value)?.["models"];
    const models: Capabilities["models"] = [];
    if (Array.isArray(entries)) {for (const entry of entries) {
      const id = field(entry, "slug");
      const levels = record(entry)?.["supported_reasoning_levels"];
      if (id) {models.push({ id, efforts: Array.isArray(levels) ? levels.map(x => field(x, "effort")).filter((x): x is string => !!x) : [] });}
    }}
    return { tool: "codex", command: profile.command, available: true, detail: "模型列表来自本机 Codex 能力缓存；实际访问以调用结果为准。", models, reviewSupported: true };
  }

  /** 创建或精确续接 Codex worker；输入调用/事件回调；返回进程句柄；能力和启动错误传播。 */
  async start(request: WorkerRequest, emit: (event: WorkerEvent) => void): Promise<WorkerHandle> {
    request.onPhase?.("preparing");
    await checkExecutable(request.profile.command);
    if (request.run.binding.effort && !["low", "medium", "high", "xhigh", "max", "ultra"].includes(request.run.binding.effort)) {throw new Error("Codex 不支持这个思考等级。");}
    // 只取 MCP 名称；不展示或保存其中的环境/认证值。委派线程不能再次调度或通过 MCP 绕过审查权限。
    const raw = await metadata(request.profile.command, ["mcp", "list", "--json"], request.task.project.root, this.launcher, { ...process.env, ...(request.profile.codexHome ? { CODEX_HOME: request.profile.codexHome } : {}) });
    const servers: unknown = JSON.parse(raw);
    if (!Array.isArray(servers)) {throw new Error("无法确认 Codex MCP 隔离状态。");}
    const args = ["exec", "--json", "--sandbox", (request.run.role === "executor" || request.run.role === "scriptExecutor") ? "workspace-write" : "read-only", "--skip-git-repo-check", "-c", "features.multi_agent=false", "-c", 'approval_policy="never"'];
    for (const name of new Set([...servers.map(server => field(server, "name")), "codex_team"])) {
      if (name) {
        if (!/^[A-Za-z0-9_-]+$/.test(name)) {throw new Error("存在不能安全隔离的 MCP 名称，未启动 Codex worker。");}
        // CLI 在加载 bootstrap 层时就校验 transport；仅给不存在的入口 enabled=false 会导致无效配置。
        args.push("-c", `mcp_servers.${name}={command=${JSON.stringify(request.profile.command)},enabled=false}`);
      }
    }
    if (request.run.binding.model) {args.push("-m", request.run.binding.model);}
    if (request.run.binding.effort) {args.push("-c", `model_reasoning_effort=${JSON.stringify(request.run.binding.effort)}`);}
    if (request.resumeSession) {args.push("resume", request.resumeSession);}
    args.push("-");
    let reconnecting = false;
    return jsonWorker(request, args, (value, state) => {
      const row = record(value), type = field(row, "type");
      if (type === "thread.started") { const id = field(row, "thread_id"); if (id) {event(emit, "session", id);} }
      const item = record(row?.["item"]);
      if (type === "item.completed" && field(item, "type") === "agent_message") { const text = field(item, "text") ?? ""; state.text = text; event(emit, "text", text); }
      if (type === "turn.failed" || type === "error") {
        const reason = diagnostic(field(row?.["error"], "message") ?? field(row, "message") ?? "Codex 调用失败。");
        // CLI 在同一轮里自行重连。只记录进度，继续等最终结果，不另发任务。
        if (type === "error" && /^Reconnecting(?:\.\.\.|…)\s*(?:\d+\s*\/\s*\d+\b|$)/i.test(reason.trimStart())) {
          reconnecting = true;
          event(emit, "error", reason);
          return;
        }
        if (state.terminal?.state !== "unknown") {
          state.terminal = { state: /401|403|auth|permission|denied/i.test(reason) ? "needs_input" : "failed", text: state.text, reason };
        }
      }
      if (type === "turn.completed") {
        event(emit, "usage", JSON.stringify(row?.["usage"] ?? {}));
        state.terminal ??= reconnecting && !state.text.trim()
          ? { state: "unknown", text: "", reason: "Codex 重连后未返回有效结果，请核实原运行。" }
          : { state: "succeeded", text: state.text, reason: "" };
      }
    }, this.launcher);
  }
}
