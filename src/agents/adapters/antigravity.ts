import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { client, methods, ndJsonStream, type NewSessionResponse, type RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { record } from "../../models";
import { localTimeContext } from "../localTimeContext";
import { neonModelPattern } from "../contracts";
import type { Capabilities, ToolProfile, WorkerAdapter, WorkerEvent, WorkerHandle, WorkerRequest, WorkerResult } from "../contracts";
import { abortSetup, matchesScriptCommand, checkExecutable, diagnostic, event, field, jsonWorker, launch, preflightRetryDelays, stopProcess, type Launcher } from "./process";

type Options = NonNullable<NewSessionResponse["configOptions"]>;

// The CLI checks eligibility before opening a conversation. "oauth2" in the URL is not a login failure.
const googleDisconnect = /^(?:Get|Post) "https:\/\/(?:[\w-]+\.)+googleapis\.com\/[^"\r\n]*": (?:(unexpected )?EOF|context deadline exceeded|net\/http: TLS handshake timeout|(?:read tcp [^\r\n]+: )?(?:connection reset by peer|i\/o timeout))$/i;
const eligibilityPrefix = /^Eligibility check failed: /i;
const prematureToolMessage = "Antigravity 在提交前请求了工具权限，已停止。";

/** 只标记提交前未取得模型列表的情况，不能用来重发已提交的任务。 */
class MissingModelList extends Error {}

/** ACP 断线时可能只返回 mode。输入会话选项，返回非空模型 ID 列表，缺失时抛 MissingModelList。 */
function modelIds(options: Options): string[] {
  const ids = values(option(options, "model"));
  if (!ids.length) {throw new MissingModelList("Antigravity 未返回模型列表。");}
  return ids;
}

/** 仅将明确的模型配置请求断线转为可重试错误，其余启动错误原样传播。 */
function modelSetupError(error: unknown): unknown {
  const match = error instanceof Error && /^failed to get model config: (?:failed to get load code assist response: )?(.+)$/i.exec(error.message);
  return match && googleDisconnect.test(match[1] ?? "") ? new MissingModelList("Antigravity 读取模型列表时连接中断。") : error;
}

/** 每次准备失败并确认进程退出后才重试。输入准备操作和可选通知、停止检查，返回准备结果，取消、耗尽或其他异常时停止。 */
async function retryModelList<T>(prepare: () => Promise<T>, emit?: (value: WorkerEvent) => void, isStopped?: () => boolean): Promise<T> {
  for (let attempt = 0; !isStopped?.(); attempt++) {
    try {return await prepare();}
    catch (error) {
      if (!(error instanceof MissingModelList)) {throw error;}
      if (isStopped?.()) {break;}
      const wait = preflightRetryDelays[attempt];
      if (!wait) {throw new Error(error.message + "重试已达上限，任务未发送。请检查网络和登录状态。");}
      if (emit) {event(emit, "error", error.message + `任务未发送，${wait / 1000} 秒后重试（${attempt + 1}/${preflightRetryDelays.length}）。`);}
      await delay(wait);
    }
  }
  throw new Error("任务已停止，未提交给 Antigravity。");
}

/** 读取实际会话配置项；输入最新选项与类别；返回选项或空值；不抛异常。 */
function option(options: Options, category: string): Options[number] | undefined {
  return options.find(value => value.category === category || value.id === category);
}
/** 读取 ACP 选择项及分组项；输入配置项；返回允许值；不抛异常。 */
function values(value: unknown): string[] {
  const choices = record(value)?.["options"];
  if (!Array.isArray(choices)) {return [];}
  return choices.flatMap(choice => {
    const id = field(choice, "value"), nested = record(choice)?.["options"];
    return id ? [id] : Array.isArray(nested) ? nested.map(row => field(row, "value")).filter((id): id is string => id !== null) : [];
  });
}
/** 校验写操作的明确位置在项目内；输入权限请求与根目录；返回是否允许；不抛异常。 */
function inside(permission: RequestPermissionRequest, root: string): boolean {
  const locations = permission.toolCall.locations;
  return !!locations?.length && locations.every(location => {
    const path = relative(resolve(root), resolve(root, location.path));
    return !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`);
  });
}

/** Antigravity 官方 ACP；沿用插件下载的原生 CLI 和登录，不主动发起 OAuth。 */
export class AntigravityAdapter implements WorkerAdapter {
  /** 输入进程边界和握手超时毫秒数；无返回；不启动进程，不抛异常。 */
  constructor(private readonly launcher: Launcher = launch, private readonly setupMilliseconds = 15000) {}

  /** 打开执行者 ACP；输入入口、目录、权限和通知处理、可选作业 ID；返回连接；启动/握手失败核实停止后抛出。 */
  private async open(profile: ToolProfile, root: string, permission: (value: RequestPermissionRequest) => { outcome: { outcome: "cancelled" } | { outcome: "selected"; optionId: string } }, update: (value: unknown) => void, jobId?: string) {
    await checkExecutable(profile.command);
    const child = this.launcher(profile.command, ["acp", "--app-data-dir", "antigravity"], { cwd: root, windowsHide: true, detached: true, env: { ...process.env, ...(jobId ? { CODEX_TEAM_JOB_ID: jobId } : {}) } });
    child.stderr.resume();
    const app = client({ name: "codex-account-helper" })
      .onRequest(methods.client.session.requestPermission, ({ params }) => permission(params))
      .onNotification(methods.client.session.update, ({ params }) => update(params));
    const connection = app.connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)));
    child.once("error", () => connection.close(new Error("Antigravity 入口无法启动。")));
    const timer = setTimeout(() => { connection.close(new Error("Antigravity 握手超时。")); void stopProcess(child); }, this.setupMilliseconds);
    try {
      const init = await connection.agent.request(methods.agent.initialize, { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "codex-account-helper", version: "1" } });
      return { child, connection, loadSession: init.agentCapabilities?.loadSession === true };
    } catch (error) { connection.close(); return abortSetup(child, error); }
    finally { clearTimeout(timer); }
  }

  /** 通过原生受限 JSONL 做只读审查；输入角色与回调；返回受守护句柄；启动错误抛出，权限软拒绝不能判成功。 */
  private async review(request: WorkerRequest, emit: (event: WorkerEvent) => void): Promise<WorkerHandle> {
    // 当前 native ACP 不采用前置 --settings；headless 的 Ask 已通过真实写入拒绝测试。
    // 完整命令匹配避免把额外选项、重定向或第二条命令一并放行。
    const queryReview = request.run.role !== "cageEditor";
    const queries = ["rg --files", "git --no-optional-locks -c core.fsmonitor=false status --short",
      "git --no-pager diff --no-ext-diff --no-textconv", "git --no-pager diff --cached --no-ext-diff --no-textconv"];
    const ask = ["write_file(*)", "unsandboxed(*)", "mcp(*)", "execute_url(*)"];
    const settings = queryReview
      ? { toolPermission: "request-review", permissions: { ask, allow: queries.map(query => `command(regex:^${query.replaceAll(".", "[.]")}$)`) } }
      : { permissions: { ask: [...ask, "command(*)"] } };
    const args = ["--settings", JSON.stringify(settings), "--input-format", "stream-json", "--output-format", "stream-json", "--mode", "plan"];
    let model = request.run.binding.model;
    if (!queryReview && model === "neon") {
      const capabilities = await this.probe(request.profile);
      const models = capabilities.models.filter(entry => neonModelPattern.test(entry.id));
      const selected = models.find(entry => entry.id === model) ?? models.find(entry => entry.id === capabilities.defaultModel) ?? (models.length === 1 ? models[0] : undefined);
      if (!selected) {throw new Error("旧配置中的 neon 无法匹配到唯一模型，请在 Cage 话术润色中重新选择 Antigravity 模型。");}
      model = selected.id;
    }
    if (model) {args.push("--model", model);}
    if (request.run.binding.effort) {args.push("--effort", request.run.binding.effort);}
    if (request.resumeSession) {args.push("--conversation", request.resumeSession);}
    const queryHint = queryReview ? `\nAvailable read-only inspection commands (use exactly as shown):\n${queries.join("\n")}\nUse the native read and search tools for individual files.` : "";
    const input = { event: "user", message: { content: `${localTimeContext()}${queryHint}\n${request.run.prompt}` } };
    let denied = false, firstEvent = true;
    return jsonWorker({ ...request, run: { ...request.run, prompt: JSON.stringify(input) + "\n" } }, args, (value, state) => {
      if (state.terminal?.retryablePreflight) {
        state.terminal = { state: "unknown", text: "", reason: "Antigravity 预检失败后仍有事件，无法确认发送状态。" };
      }
      if (state.terminal) {return;}
      const kind = field(value, "event");
      const onlyResult = firstEvent && kind === "result";
      firstEvent = false;
      const item = record(value);
      if (kind === "init") {
        const session = field(value, "conversation_id"), model = field(item?.["init"], "model");
        if (session) {event(emit, "session", session);}
        if (model) {event(emit, "model", model);}
      }
      if (kind === "step_update") {
        const step = record(item?.["step_update"]);
        if (field(step, "step_type") === "agent_response") {
          const chunk = field(step, "text_delta");
          if (chunk) {state.text += chunk; event(emit, "text", chunk);}
        }
        if (field(step, "step_type") === "tool") {
          const error = field(record(step?.["tool_info"])?.["error"], "message");
          if (error && /permission|denied|认证|权限/i.test(error)) {denied = true;}
          event(emit, "tool", field(step, "tool_name") ?? "Antigravity 工具");
        }
      }
      if (kind === "result") {
        const result = record(item?.["result"]), status = field(result, "status"), reason = diagnostic(field(result, "error") ?? "");
        const text = field(result, "response") ?? state.text;
        const session = field(result, "conversation_id");
        if (session) {event(emit, "session", session);}
        event(emit, "usage", JSON.stringify(result?.["usage"] ?? {}));
        const usage = record(result?.["usage"]);
        if (onlyResult && !request.resumeSession && !request.run.resumeRunId && status === "ERROR" &&
            !session && !field(value, "conversation_id") && !text && usage?.["total_tokens"] === 0 &&
            Object.values(usage).every(count => count === 0) && eligibilityPrefix.test(reason) && googleDisconnect.test(reason.replace(eligibilityPrefix, ""))) {
          state.terminal = { state: "failed", retryablePreflight: true, text: "", reason };
          return;
        }
        state.terminal = { state: denied || status === "WAITING" || /auth|log.?in|401|403|permission|denied|认证|权限/i.test(reason) ? "needs_input" : status === "SUCCESS" ? "succeeded" : status === "CANCELED" || status === "INTERRUPTED" ? "cancelled" : status === "ERROR" ? "failed" : "unknown", text, reason: denied ? "Antigravity 审查请求了只读角色不允许的操作，已由原生权限拒绝。" : reason };
      }
    }, this.launcher);
  }

  /** 在本轮最新配置上选择值；输入连接、会话、配置、类别及目标值；返回服务器新配置；不支持或未确认选择时抛 Error，协议错误传播。 */
  private async select(connection: Awaited<ReturnType<AntigravityAdapter["open"]>>["connection"], sessionId: string, options: Options, category: string, wanted: string): Promise<Options> {
    const selected = option(options, category);
    if (!selected || !values(selected).includes(wanted)) {
      if (category === "model") {throw new Error(`Antigravity 当前会话的模型列表中没有所选模型：${wanted}。未切换到其他模型。`);}
      throw new Error(`Antigravity 不支持所选${category === "thought_level" ? "思考等级" : "模式"}：${wanted}`);
    }
    const result = await connection.agent.request(methods.agent.session.setConfigOption, { sessionId, configId: selected.id, value: wanted });
    modelIds(result.configOptions);
    if (option(result.configOptions, category)?.currentValue !== wanted) {throw new Error("Antigravity 未确认所选配置，已停止调用。");}
    return result.configOptions;
  }

  /** 读取各模型实际思考等级；输入原生入口；返回可选模型，不启动推理；认证/协议错误传播并停止本次进程。 */
  async probe(profile: ToolProfile): Promise<Capabilities> {
    return retryModelList(() => this.probeOnce(profile));
  }

  /** 单次探测原生入口，返回模型和思考等级。缺少列表、协议失败或无法确认进程退出时抛出。 */
  private async probeOnce(profile: ToolProfile): Promise<Capabilities> {
    let denied = false;
    const opened = await this.open(profile, process.cwd(), () => {
      denied = true;
      return { outcome: { outcome: "cancelled" } };
    }, () => undefined);
    const timer = setTimeout(() => { opened.connection.close(new Error("Antigravity 能力读取超时。")); void stopProcess(opened.child); }, this.setupMilliseconds);
    try {
      const session = await opened.connection.agent.request(methods.agent.session.new, { cwd: process.cwd(), mcpServers: [] });
      let options = session.configOptions ?? [];
      const defaultModel = field(option(options, "model"), "currentValue");
      const models: Capabilities["models"] = [];
      for (const id of modelIds(options)) {
        options = await this.select(opened.connection, session.sessionId, options, "model", id);
        models.push({ id, efforts: values(option(options, "thought_level")) });
      }
      if (denied) {throw new Error(prematureToolMessage);}
      return { tool: "antigravity", command: profile.command, available: true, detail: "沿用 Antigravity 插件登录；模型和等级来自原生会话，实际推理授权由服务端判断。", models, ...(defaultModel && models.some(entry => entry.id === defaultModel) ? { defaultModel } : {}), reviewSupported: true };
    } catch (error) {throw denied ? new Error(prematureToolMessage) : modelSetupError(error);}
    finally { clearTimeout(timer); opened.connection.close(); if (!await stopProcess(opened.child)) {throw new Error("无法核实 Antigravity 能力探测进程已停止。");} }
  }

  /** 运行或精确加载会话；输入已选角色及事件回调；返回可取消句柄；配置/认证/启动错误抛出，运行断连标记未知且禁止重发。 */
  async start(request: WorkerRequest, emit: (event: WorkerEvent) => void): Promise<WorkerHandle> {
    if (request.run.role !== "executor" && request.run.role !== "scriptExecutor") {return this.review(request, emit);}
    request.onPhase?.("preparing");
    return retryModelList(() => this.startExecutor(request, emit), emit, request.isStopped);
  }

  /** 按原请求和事件回调准备一次执行，返回已提交的运行句柄。准备失败须核实退出，提交后的错误不能转成预检重试。 */
  private async startExecutor(request: WorkerRequest, emit: (event: WorkerEvent) => void): Promise<WorkerHandle> {
    let text = "", denied = false, cancelled = false, prompting = false;
    const opened = await this.open(request.profile, request.task.project.root, permission => {
      const kind = permission.toolCall.kind;
      const read = kind === "read" || kind === "search";
      // 原生命令请求没有 locations，使用本次进程的项目 cwd；文件编辑仍须有明确位置。
      const write = request.run.role === "executor" && (kind === "execute" || (["edit", "delete", "move"].includes(kind ?? "") && inside(permission, request.task.project.root)));
      const script = request.run.role === "scriptExecutor" && kind === "execute" && matchesScriptCommand(permission.toolCall.rawInput, request.run.scriptCommand)
        && (!permission.toolCall.locations?.length || inside(permission, request.task.project.root));
      const selected = prompting && (read || write || script) ? permission.options.find(value => value.kind === "allow_once") : undefined;
      if (!selected) {denied = true;}
      event(emit, "tool", `${kind ?? "unknown"}: ${permission.toolCall.title ?? "工具请求"}`);
      return { outcome: selected ? { outcome: "selected", optionId: selected.optionId } : { outcome: "cancelled" } };
    }, value => {
      const update = record(record(value)?.["update"]);
      if (prompting && field(update, "sessionUpdate") === "agent_message_chunk") {
        const chunk = field(update?.["content"], "text");
        if (chunk) {text += chunk; event(emit, "text", chunk);}
      }
    }, request.run.id);
    const { connection, child } = opened;
    const timer = setTimeout(() => { connection.close(new Error("Antigravity 会话设置超时。")); void stopProcess(child); }, this.setupMilliseconds);
    try {
      if (request.resumeSession && !opened.loadSession) {throw new Error("此 Antigravity 版本未声明会话恢复能力。");}
      const session = request.resumeSession
        ? await connection.agent.request(methods.agent.session.load, { cwd: request.task.project.root, mcpServers: [], sessionId: request.resumeSession })
        : await connection.agent.request(methods.agent.session.new, { cwd: request.task.project.root, mcpServers: [] });
      const sessionId = request.resumeSession ?? ("sessionId" in session ? session.sessionId : null);
      if (typeof sessionId !== "string" || !sessionId) {throw new Error("Antigravity 未返回明确的会话 ID。");}
      let options = session.configOptions ?? [];
      modelIds(options);
      options = await this.select(connection, sessionId, options, "mode", "default");
      if (request.run.binding.model) {options = await this.select(connection, sessionId, options, "model", request.run.binding.model);}
      if (request.run.binding.effort) {options = await this.select(connection, sessionId, options, "thought_level", request.run.binding.effort);}
      if (denied) {throw new Error(prematureToolMessage);}
      const model = option(options, "model")?.currentValue;
      if (request.run.binding.model && model !== request.run.binding.model) {throw new Error("Antigravity 未保持所选模型，任务未发送。");}
      if (!child.pid) {throw new Error("Antigravity 执行进程未启动。");}
      if (request.isStopped?.()) {throw new Error("任务已停止，未提交给 Antigravity。");}
      // 只记录通过配置检查的会话，避免将重试前的空会话交给后续续接。
      event(emit, "session", sessionId);
      if (typeof model === "string") {event(emit, "model", model);}
      clearTimeout(timer);
      // session/load 会重播旧消息；只将本次 prompt 后的回复作为新结果。
      prompting = true;
      request.onPhase?.("submitting");
      const done = connection.agent.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text: localTimeContext() }, { type: "text", text: request.run.prompt }] }).then((result): WorkerResult => ({
        state: denied ? "needs_input" : cancelled || result.stopReason === "cancelled" ? "cancelled" : result.stopReason === "end_turn" ? "succeeded" : "failed",
        text, reason: denied ? "Antigravity 请求了本角色不允许的操作，已停止。" : result.stopReason === "end_turn" ? "" : `Antigravity 停止：${result.stopReason}`,
      }), (error: unknown): WorkerResult => {
        const reason = diagnostic(String(error));
        return { state: cancelled ? "cancelled" : /auth|log.?in|sign.?in|401|403|认证|登录/i.test(reason) ? "needs_input" : "unknown", text, reason };
      }).then(async result => {
        connection.close();
        return await stopProcess(child) ? result : { state: "unknown" as const, text, reason: "无法核实 Antigravity 进程已停止，禁止重复执行。" };
      });
      return { pid: child.pid, done, async cancel(): Promise<boolean> { cancelled = true; await connection.agent.notify(methods.agent.session.cancel, { sessionId }).catch(() => undefined); return stopProcess(child); } };
    } catch (error) {
      connection.close();
      if (prompting) {return abortSetup(child, error);}
      return abortSetup(child, denied ? new Error(prematureToolMessage) : modelSetupError(error));
    } finally { clearTimeout(timer); }
  }
}
