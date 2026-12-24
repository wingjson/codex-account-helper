import { Readable, Writable } from "node:stream";
import { isAbsolute, relative, resolve } from "node:path";
import { client, methods, ndJsonStream, type ClientConnection, type NewSessionResponse, type RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { record } from "../../models";
import { localTimeContext } from "../localTimeContext";
import type { Capabilities, ToolProfile, WorkerAdapter, WorkerEvent, WorkerHandle, WorkerRequest, WorkerResult } from "../contracts";
import { abortSetup, matchesScriptCommand, checkExecutable, diagnostic, event, field, launch, stopProcess, type Launcher } from "./process";

type Options = NonNullable<NewSessionResponse["configOptions"]>;
type Category = "model" | "thought_level";

/** Find the live ACP control by category or its known protocol ID. */
function option(options: Options, category: Category): Options[number] | undefined {
  const id = category === "model" ? "model" : "reasoning_effort";
  return options.find(entry => entry.category === category || entry.id === id);
}

/** Read selectable values, including grouped ACP options. */
function values(option: unknown): string[] {
  const rows = record(option)?.["options"];
  if (!Array.isArray(rows)) {return [];}
  return rows.flatMap(row => {
    const value = field(row, "value"), nested = record(row)?.["options"];
    return value ? [value] : Array.isArray(nested) ? nested.map(entry => field(entry, "value")).filter((entry): entry is string => Boolean(entry)) : [];
  });
}

/** Read per-model effort metadata, using the session controls only for the active model. */
function choices(session: NewSessionResponse): Capabilities["models"] {
  const options = session.configOptions ?? [];
  const model = option(options, "model");
  const catalog = record(record(session)?.["models"])?.["availableModels"];
  const entries: unknown[] = Array.isArray(catalog) ? catalog : [];
  return values(model).map(id => {
    const metadata = record(record(entries.find(entry => field(entry, "modelId") === id))?.["_meta"]);
    const efforts = metadata?.["reasoningEfforts"];
    if (metadata?.["supportsReasoningEffort"] === false) {return { id, efforts: [] };}
    return { id, efforts: Array.isArray(efforts)
      ? efforts.map(entry => field(entry, "value")).filter((entry): entry is string => Boolean(entry))
      : field(model, "currentValue") === id ? values(option(options, "thought_level")) : [] };
  });
}

/** 检查工具请求位置位于项目内；输入 permission 与根目录；返回是否可批准；不抛异常。 */
function inside(permission: RequestPermissionRequest, root: string): boolean {
  return (permission.toolCall.locations ?? []).every(location => {
    const path = relative(resolve(root), resolve(root, location.path));
    return !isAbsolute(path) && path !== ".." && !path.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`);
  });
}

/** 原生 Grok ACP；使用 SDK 和当前协议，不模拟 TUI。 */
export class GrokAdapter implements WorkerAdapter {
  /** 输入进程边界，默认真实启动；无返回；不抛异常。 */
  constructor(private readonly launcher: Launcher = launch, private readonly setupMilliseconds = 15000) {}

  /** 认证后发现账户实际模型列表；输入入口；返回能力；协议/认证/启动错误传播，不消耗模型推理。 */
  async probe(profile: ToolProfile): Promise<Capabilities> {
    const root = process.cwd();
    const opened = await this.open(profile, root, () => ({ outcome: { outcome: "cancelled" as const } }), () => undefined);
    const timer = setTimeout(() => { opened.connection.close(new Error("Grok 会话设置超时。")); void stopProcess(opened.child); }, this.setupMilliseconds);
    try {
      const session = await opened.connection.agent.request(methods.agent.session.new, { cwd: root, mcpServers: [], _meta: { rules: localTimeContext() } });
      const models = choices(session);
      if (!models.length) {throw new Error("Grok ACP 未返回模型，请检查原生登录后刷新。");}
      const defaultModel = field(option(session.configOptions ?? [], "model"), "currentValue");
      return { tool: "grok", command: profile.command, available: true, detail: "模型和思考强度来自 Grok ACP，登录或更新后可重新刷新。",
        models, ...(defaultModel && models.some(entry => entry.id === defaultModel) ? { defaultModel } : {}), reviewSupported: true };
    } finally { clearTimeout(timer); opened.connection.close(); await stopProcess(opened.child); }
  }

  /** 建立受控 ACP 连接；输入入口/目录/权限和通知处理；返回连接与进程；失败先停止本次进程。 */
  private async open(profile: ToolProfile, root: string, permission: (value: RequestPermissionRequest) => { outcome: { outcome: "cancelled" } | { outcome: "selected"; optionId: string } }, update: (value: unknown) => void, jobId?: string): Promise<{ child: ReturnType<Launcher>; connection: ClientConnection; loadSession: boolean }> {
    await checkExecutable(profile.command);
    const child = this.launcher(profile.command, ["--no-subagents", "agent", "--no-leader", "stdio"], { cwd: root, windowsHide: true, detached: true, env:{...process.env,...(jobId?{CODEX_TEAM_JOB_ID:jobId}:{})} });
    child.stderr.resume();
    let startupError: Error | undefined;
    child.on("error", error => { startupError = error; });
    const app = client({ name: "codex-account-helper" })
      .onRequest(methods.client.session.requestPermission, ({ params }) => permission(params))
      .onNotification(methods.client.session.update, ({ params }) => update(params));
    const connection = app.connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)));
    const timer = setTimeout(() => { connection.close(new Error("Grok 握手超时。")); void stopProcess(child); }, this.setupMilliseconds);
    try {
      const init = await connection.agent.request(methods.agent.initialize, { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "codex-account-helper", version: "1" } });
      const cached = init.authMethods?.find(x => x.id === "cached_token");
      if (cached) {await connection.agent.request(methods.agent.authenticate, { methodId: cached.id, _meta: { headless: true } });}
      if (startupError) {throw startupError;}
      return { child, connection, loadSession: init.agentCapabilities?.loadSession === true };
    } catch (error) { connection.close(); return abortSetup(child, error); }
    finally { clearTimeout(timer); }
  }

  /** 新建或精确加载会话并运行；输入快照与回调；返回可取消句柄；能力不足/启动错误抛出，运行失败成为结果。 */
  async start(request: WorkerRequest, emit: (event: WorkerEvent) => void): Promise<WorkerHandle> {
    request.onPhase?.("preparing");
    let text = "", denied = false, cancelled = false;
    const opened = await this.open(request.profile, request.task.project.root, p => {
      const kind = p.toolCall.kind;
      const read = kind === "read" || kind === "search";
      const write = request.run.role === "executor" && ["edit", "execute", "delete", "move"].includes(kind ?? "") && inside(p, request.task.project.root);
      const script = request.run.role === "scriptExecutor" && kind === "execute" && matchesScriptCommand(p.toolCall.rawInput, request.run.scriptCommand)
        && (!p.toolCall.locations?.length || inside(p, request.task.project.root));
      const option = read || write || script ? p.options.find(x => x.kind === "allow_once") : undefined;
      event(emit, "tool", `${kind ?? "unknown"}: ${p.toolCall.title ?? "工具请求"}`);
      if (!option) {denied = true;}
      return { outcome: option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" } };
    }, value => {
      const update = record(record(value)?.["update"]);
      if (field(update, "sessionUpdate") === "agent_message_chunk") { const chunk = field(update?.["content"], "text"); if (chunk) { text += chunk; event(emit, "text", chunk); } }
    },request.run.id);
    const { connection, child } = opened;
    const setupTimer = setTimeout(() => { connection.close(new Error("Grok 会话设置超时。")); void stopProcess(child); }, this.setupMilliseconds);
    try {
      if (request.resumeSession && !opened.loadSession) {throw new Error("此 Grok 版本未声明会话恢复能力。");}
      const session = request.resumeSession
        ? await connection.agent.request(methods.agent.session.load, { cwd: request.task.project.root, mcpServers: [], sessionId: request.resumeSession })
        : await connection.agent.request(methods.agent.session.new, { cwd: request.task.project.root, mcpServers: [], _meta: { rules: localTimeContext() } });
      const sessionId = request.resumeSession ?? ("sessionId" in session ? session.sessionId : null);
      if (!sessionId || typeof sessionId !== "string") {throw new Error("Grok 没有返回明确会话 ID。");}
      event(emit, "session", sessionId);
      let options = session.configOptions ?? [];
      for (const [category, wanted] of [["model", request.run.binding.model], ["thought_level", request.run.binding.effort]] as const) {
        if (!wanted) {continue;}
        const control = option(options, category);
        const label = category === "model" ? "模型" : "思考强度";
        if (!control || !values(control).includes(wanted)) {throw new Error("Grok 不支持所选" + label + "：" + wanted);}
        const applied = await connection.agent.request(methods.agent.session.setConfigOption, { sessionId, configId: control.id, value: wanted });
        options = applied.configOptions;
        if (field(option(options, category), "currentValue") !== wanted) {throw new Error("Grok 未确认所选" + label + "：" + wanted);}
      }
      const model = field(option(options, "model"), "currentValue");
      if (typeof model === "string") {event(emit, "model", model);}
      if (!child.pid) {throw new Error("Grok 执行进程未启动。");}
      if (request.isStopped?.()) {throw new Error("任务已停止，未提交给 Grok。");}
      clearTimeout(setupTimer);
      request.onPhase?.("submitting");
      const prompt = connection.agent.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text: localTimeContext() }, { type: "text", text: request.run.prompt }] });
      const done: Promise<WorkerResult> = prompt.then((result): WorkerResult => {
        if (result._meta) {event(emit, "usage", JSON.stringify(result._meta));}
        return { state: denied ? "needs_input" : cancelled || result.stopReason === "cancelled" ? "cancelled" : result.stopReason === "end_turn" ? "succeeded" : "failed", text, reason: denied ? "工具操作超出本角色权限，已停止。" : result.stopReason === "end_turn" ? "" : `Grok 停止：${result.stopReason}` };
      }, (error: unknown): WorkerResult => ({ state: "failed", text, reason: diagnostic(String(error)) })).then(async result => {
        connection.close();
        return await stopProcess(child) ? result : { state: "unknown" as const, text, reason: "无法核实 Grok 进程已停止，禁止重复执行。" };
      });
      return { pid: child.pid, done, async cancel(): Promise<boolean> { cancelled = true; await connection.agent.notify(methods.agent.session.cancel, { sessionId }).catch(() => undefined); return stopProcess(child); } };
    } catch (error) { connection.close(); return abortSetup(child, error); }
    finally { clearTimeout(setupTimer); }
  }
}
