import * as vscode from "vscode";
import { readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { atomicJson, readJson, withLock } from "./coordination";
import { bridgeViews, sidebarSession, windowSessionRunning } from "./bridge";
import { codexHome, openSession, readSessionState, sessionTitle } from "./sessions";
import { NativeTurnNotSent, readNativeCodexSessionRunning, startNativeCodexSessionTurn } from "./services/codexNativeSessionStatus";
import { ContextJournal } from "./contextJournal";
import { ContextHandoff, goalAllowsHandoff, handoffRecordSchema, handoffSummarySchema, handoffTitle, nextHandoffTitle, retainUserMessages, sessionIdSchema, type HandoffRecord, type HandoffSettings, type HandoffSnapshot } from "./contextHandoff";
import { record } from "./models";
import { normalizeNativePath } from "./utils/nativePaths";

/** 读取本机配置的目录名和关键词映射；无参数，未配置时返回空表，配置读取错误传播。 */
function projectAliases(): Record<string, string> {
  return vscode.workspace.getConfiguration("codexAccountHelper").get<Record<string, string>>("projectTitleAliases", {});
}

/** 优先从本窗口读取与数据库日志一致的状态，旧版本继续使用原生通道。 */
async function handoffState(id: string) {
  let windowOwner = false;
  const state = await readSessionState(id, async (home, thread, file) => {
    const running = await windowSessionRunning(thread, file);
    windowOwner = running !== undefined;
    return running ?? await readNativeCodexSessionRunning(home, thread);
  });
  return { ...state, windowOwner };
}

/** 发送交接轮次；输入会话、正文、原设置及摘要的预期工作轮次；官方接受时返回 ID，摘要未提交时返回 undefined；未知结果抛错。 */
async function startTurn(id: string, prompt: string, settings: HandoffSettings, summary: false): Promise<string>;
async function startTurn(id: string, prompt: string, settings: HandoffSettings, summary: true, expectedTurnId: string): Promise<string | undefined>;
async function startTurn(id: string, prompt: string, settings: HandoffSettings, summary: boolean, expectedTurnId?: string): Promise<string | undefined> {
  const state = await handoffState(id).catch((error: unknown) => {
    if (summary) {return undefined;}
    throw error;
  });
  if (!state) {return undefined;}
  if (!summary) {
    if (state.running === true || state.turnId || state.outcome === "archived" || !goalAllowsHandoff(state.goalStatus)) {throw new Error("新对话已开始其他轮次，未重复发送。");}
    const result = record(await vscode.commands.executeCommand<unknown>("codexAccountHelper.bridge", { action: "start-context-turn", id, text: prompt }));
    const turn = record(result?.["turn"]);
    if (typeof turn?.["id"] !== "string" || !turn["id"].trim()) {throw new Error("官方未确认新对话首轮，停止自动重试。");}
    return turn["id"];
  }
  if (state.running !== false || !goalAllowsHandoff(state.goalStatus) ||
    state.outcome !== "completed" || state.turnId !== expectedTurnId) {return undefined;}
  if (state.windowOwner) {
    const result = record(await vscode.commands.executeCommand<unknown>("codexAccountHelper.bridge", { action: "start-context-summary", id, expectedTurnId, rolloutPath: state.rolloutPath }));
    if (result?.["notSent"] === true) {return undefined;}
    const turn = record(result?.["turn"]);
    if (typeof turn?.["id"] !== "string" || !turn["id"].trim()) {throw new Error("官方未确认交接摘要，停止自动重试。");}
    return turn["id"];
  }
  let turnId: string | undefined;
  const started = await startNativeCodexSessionTurn(codexHome(), id, {
    threadId: id, input: [{ type: "text", text: prompt, text_elements: [] }],
    cwd: settings.cwd, model: settings.model, effort: settings.effort,
    approvalPolicy: settings.approvalPolicy, ...(settings.permissions ? {} : { sandboxPolicy: settings.sandboxPolicy }),
    disabledPluginIds: settings.disabledPluginIds,
    ...(settings.approvalsReviewer ? { approvalsReviewer: settings.approvalsReviewer } : {}),
    ...(settings.summary !== undefined ? { summary: settings.summary } : {}),
    ...(settings.serviceTier ? { serviceTier: settings.serviceTier } : {}),
    outputSchema: z.toJSONSchema(handoffSummarySchema),
  }, undefined, accepted => { turnId = accepted; }).catch((error: unknown) => {
    if (error instanceof NativeTurnNotSent) {return false;}
    throw error;
  });
  if (!started) {return undefined;}
  if (!turnId) {throw new Error("官方未确认交接轮次，停止自动重试。");}
  return turnId;
}

/** 在账号切换循环中推进交接，使用原官方进程和已有页面定位。 */
export class ContextHandoffRuntime {
  private readonly engine: ContextHandoff;
  private readonly journal = new ContextJournal(codexHome());
  private readonly directory: string;
  private readonly targetSources = new Map<string, string>();
  private disposed = false;
  private work: Promise<void> | undefined;

  /** 输入私有存储目录、提交许可与状态通知；创建交接运行器；无返回；不启动模型或定时器。 */
  constructor(directory: string, private readonly allowed: () => boolean, private readonly notice: (message: string) => void) {
    this.directory = join(directory, "context-handoffs");
    this.engine = new ContextHandoff({
      allowed: () => this.canRun(),
      load: id => this.load(id),
      legacyCancelledAt: async id => (await stat(this.file(id))).mtimeMs,
      save: row => this.save(row),
      snapshot: (id, cutoff) => this.snapshot(id, cutoff),
      startSummary: (id, prompt, settings, expectedTurnId) => startTurn(id, prompt, settings, true, expectedTurnId),
      prepareCreation: (row, title) => this.prepareCreation(row, title),
      create: settings => this.create(settings),
      open: (source, target) => this.open(source, target),
      startContinuation: (id, prompt, settings) => startTurn(id, prompt, settings, false),
      notice,
    }, projectAliases);
  }

  /** 当前是否仍可开始提交；无输入；返回许可状态；不抛约定异常。 */
  private canRun(): boolean {return !this.disposed && this.allowed();}
  /** 生成私有记录路径；输入已验证 ID；返回文件路径；ID 无效抛 ZodError。 */
  private file(id: string): string {return join(this.directory, `${sessionIdSchema.parse(id)}.json`);}
  /** 读取明确 ID 的持久化记录；输入原 ID；返回记录或 undefined；损坏或身份冲突抛 Error。 */
  private async load(id: string): Promise<HandoffRecord | undefined> {
    const value: unknown = await readJson(this.file(id), undefined);
    if (value === undefined) {return undefined;}
    const row = handoffRecordSchema.parse(value);
    if (row.id !== id) {throw new Error("交接记录身份不一致，未执行。");}
    return row;
  }

  /** 输入已核对的交接记录；原子保存并更新目标映射；完成后返回 void；文件错误传播。 */
  private async save(row: HandoffRecord): Promise<void> {
    await atomicJson(this.file(row.id), handoffRecordSchema.parse(row));
    if (row.targetId) {this.targetSources.set(row.targetId, row.id);}
  }

  /** 输入待创建的记录和基础标题；跨窗口分配并保存序号，返回保存的记录；锁和文件错误传播。 */
  private prepareCreation(row: HandoffRecord, title: string): Promise<HandoffRecord> {
    return withLock(this.directory, "context-titles", async () => {
      const targetTitle = await nextHandoffTitle(title, this.records());
      const creating: HandoffRecord = { ...row, phase: "creating", targetTitle };
      await this.save(creating);
      return creating;
    });
  }

  /** 遍历已保存的交接记录；无输入；缺失目录返回空迭代，其他读取或校验错误传播。 */
  private async *records(): AsyncGenerator<HandoffRecord> {
    const files = await readdir(this.directory).catch((error: NodeJS.ErrnoException) => {if (error.code === "ENOENT") {return [];} throw error;});
    for (const name of files) {
      const parsed = sessionIdSchema.safeParse(name.replace(/\.json$/, ""));
      if (!name.endsWith(".json") || !parsed.success) {continue;}
      const row = await this.load(parsed.data);
      if (row) {yield row;}
    }
  }

  /** 合并增量日志和原生状态；输入明确 ID；返回完整状态；未知身份/目录/日志错误传播。 */
  private async snapshot(id: string, cutoff?: number): Promise<HandoffSnapshot> {
    const before = await handoffState(id);
    if (!before.rolloutPath || !before.cwd) {throw new Error("无法核对原会话日志与目录，未自动交接。");}
    const log = await this.journal.read(before.rolloutPath, cutoff);
    const source = this.targetSources.get(id);
    const inherited = source ? (await this.load(source))?.recentUserMessages ?? [] : [];
    const after = await handoffState(id);
    if (after.rolloutPath !== before.rolloutPath || after.cwd !== before.cwd) {throw new Error("原会话身份或目录已变化，未交接。");}
    return { ...log, id, title: await sessionTitle(id), logPath: before.rolloutPath, cwd: before.cwd, turnId: log.turnId,
      outcome: after.outcome, running: after.running, goalStatus: after.goalStatus,
      recentUserMessages: retainUserMessages([...inherited, ...log.recentUserMessages]),
      caughtUp: log.caughtUp && log.turnId === after.turnId };
  }

  /** 向窄桥接请求全新官方 thread；输入原设置；返回新 ID；官方实际设置不一致或结果未知抛 Error。 */
  private async create(settings: HandoffSettings): Promise<string> {
    if (!this.canRun()) {throw new Error("自动交接已关闭。");}
    const response = record(await vscode.commands.executeCommand<unknown>("codexAccountHelper.bridge", { action: "create-context-thread", settings }));
    const thread = record(response?.["thread"]);
    if (response?.["model"] !== settings.model || typeof response?.["cwd"] !== "string" || resolve(normalizeNativePath(response["cwd"])).toLowerCase() !== resolve(normalizeNativePath(settings.cwd)).toLowerCase() ||
      response?.["reasoningEffort"] !== settings.effort || !isDeepStrictEqual(response?.["approvalPolicy"], settings.approvalPolicy) ||
      (settings.modelProvider && response?.["modelProvider"] !== settings.modelProvider) ||
      (settings.approvalsReviewer && response?.["approvalsReviewer"] !== settings.approvalsReviewer)) {
      throw new Error("官方新会话设置与原会话不一致，停止自动接续。");
    }
    if (settings.permissions) {
      const profile = record(response["activePermissionProfile"]);
      const roots = response["runtimeWorkspaceRoots"];
      if (profile?.["id"] !== settings.permissions || profile["extends"] != null ||
        !Array.isArray(roots) || roots.length !== 1 || typeof roots[0] !== "string" ||
        resolve(normalizeNativePath(roots[0])).toLowerCase() !== resolve(normalizeNativePath(settings.cwd)).toLowerCase() ||
        !isDeepStrictEqual(response["sandbox"], settings.sandboxPolicy)) {
        throw new Error("新会话未确认原工作区权限，未发送续接。");
      }
    }
    return sessionIdSchema.parse(thread?.["id"]);
  }

  /** 命名并激活新会话后关闭旧标签；输入原/新 ID；无返回；新页面未就绪时保留旧标签并抛 Error。 */
  private async open(source: string, target: string): Promise<void> {
    const row = await this.load(source);
    if (row?.targetId !== target || !row.targetTurnId || row.phase !== "sent") {throw new Error("新会话首轮尚未确认，保留原标签。");}
    if (!row.titleApplied) {
      const title = row.targetTitle ?? handoffTitle(await sessionTitle(source) ?? `原对话 ${source.slice(0, 8)}`, new Date(), row.settings?.cwd, projectAliases());
      if (await sessionTitle(target) !== title) {
        await vscode.commands.executeCommand("codexAccountHelper.bridge", { action: "rename-context-thread", id: target, title });
      }
      await this.save({ ...row, titleApplied: true });
    }
    const views = await bridgeViews();
    const existing = views.find(view => view.path === `/local/${target}`);
    const origin = existing ?? views.find(view => view.path === `/local/${source}` && view.active) ?? views.find(view => view.path === `/local/${source}`);
    if (!origin) {throw new Error("无法确认原会话所在窗口，未切换页面。");}
    if (origin.surface === "sidebar") {await sidebarSession(target);}
    else {await openSession(target, { column: origin.column });}
    const switched = record(await vscode.commands.executeCommand<unknown>("codexAccountHelper.bridge", { action: "complete-context-handoff", source, target }));
    if (switched?.["activeTarget"] !== true || switched["sourceClosed"] !== true) {throw new Error("新会话尚未完成页面切换，保留交接记录。");}
  }

  /** 核对已打开的明确 ID 并处理对应记录；无输入；无返回；单会话错误显示后保留记录。 */
  tick(): Promise<void> {
    if (!this.canRun()) {return Promise.resolve();}
    if (this.work) {return this.work;}
    const work = this.run().finally(() => { if (this.work === work) {this.work = undefined;} });
    this.work = work; return work;
  }

  /** 一次窗口采样；无输入；无返回；目录读取或桥接错误传播。 */
  private async run(): Promise<void> {
    const views = await bridgeViews();
    const ids = new Set(views.flatMap(view => {
      const parsed = sessionIdSchema.safeParse(view.path?.replace(/^\/local\//, ""));
      return parsed.success ? [parsed.data] : [];
    }));
    if (!ids.size || !this.canRun()) {return;}
    // 其它窗口也会创建目标；每轮从已有记录更新映射，避免把过期缓存当成没有前序用户要求。
    for await (const row of this.records()) {
      if (row.targetId) {this.targetSources.set(row.targetId, row.id);}
    }
    // 已完成交接的 target 也独立监测下一次压缩；映射只用于恢复原交接，不能永久替代它。
    const sources = new Set([...ids].flatMap(id => {
      const source = this.targetSources.get(id);
      return source ? [source, id] : [id];
    }));
    for (const id of sources) {
      if (!this.canRun()) {return;}
      try {await withLock(this.directory, `context-${id}`, () => this.engine.step(id));}
      catch {this.notice("自动交接暂未完成，记录已保留；请检查原会话状态或页面适配。");}
    }
  }

  /** 账号切换前等待本次交接提交结束；无输入；返回在途 Promise；错误传播。 */
  settled(): Promise<void> {return this.work ?? Promise.resolve();}
  /** 停止后续提交；无输入及返回值；不取消已被官方接受的轮次，不抛异常。 */
  dispose(): void {this.disposed = true;}
}
