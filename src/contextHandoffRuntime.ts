import * as vscode from "vscode";
import { readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { atomicJson, readJson, withLock } from "./coordination";
import { bridgeViews, sidebarSession } from "./bridge";
import { codexHome, openSession, readSessionState } from "./sessions";
import { startNativeCodexSessionTurn } from "./services/codexNativeSessionStatus";
import { ContextJournal } from "./contextJournal";
import { ContextHandoff, goalAllowsHandoff, handoffRecordSchema, handoffSummarySchema, retainUserMessages, sessionIdSchema, type HandoffRecord, type HandoffSettings, type HandoffSnapshot } from "./contextHandoff";
import { record } from "./models";
import { normalizeNativePath } from "./utils/nativePaths";

/** 把原设置明确传给新轮次；输入会话、正文及设置；返回官方接受的 turn ID；身份、运行状态或结果未知时抛 Error，不重发。 */
async function startTurn(id: string, prompt: string, settings: HandoffSettings, summary: boolean, expectedTurnId?: string): Promise<string> {
  const state = await readSessionState(id);
  if (state.running !== false || !goalAllowsHandoff(state.goalStatus) ||
    (summary ? state.outcome !== "completed" || state.turnId !== expectedTurnId : Boolean(state.turnId) || state.outcome === "archived")) {throw new Error("会话运行状态已变化，未继续自动交接。");}
  let turnId: string | undefined;
  const started = await startNativeCodexSessionTurn(codexHome(), id, {
    threadId: id, input: [{ type: "text", text: prompt, text_elements: [] }],
    cwd: settings.cwd, model: settings.model, effort: settings.effort,
    approvalPolicy: settings.approvalPolicy, sandboxPolicy: settings.sandboxPolicy,
    disabledPluginIds: settings.disabledPluginIds,
    ...(settings.approvalsReviewer ? { approvalsReviewer: settings.approvalsReviewer } : {}),
    ...(settings.summary !== undefined ? { summary: settings.summary } : {}),
    ...(settings.serviceTier ? { serviceTier: settings.serviceTier } : {}),
    ...(summary ? { outputSchema: z.toJSONSchema(handoffSummarySchema) } : {}),
  }, undefined, accepted => { turnId = accepted; });
  if (!started || !turnId) {throw new Error("官方未确认交接轮次，停止自动重试。");}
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
      save: async row => {
        await atomicJson(this.file(row.id), handoffRecordSchema.parse(row));
        if (row.targetId) {this.targetSources.set(row.targetId, row.id);}
      },
      snapshot: (id, cutoff) => this.snapshot(id, cutoff),
      startSummary: (id, prompt, settings, expectedTurnId) => startTurn(id, prompt, settings, true, expectedTurnId),
      create: settings => this.create(settings),
      open: (source, target) => this.open(source, target),
      startContinuation: (id, prompt, settings) => startTurn(id, prompt, settings, false),
      notice,
    });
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

  /** 合并增量日志和原生状态；输入明确 ID；返回完整状态；未知身份/目录/日志错误传播。 */
  private async snapshot(id: string, cutoff?: number): Promise<HandoffSnapshot> {
    const before = await readSessionState(id);
    if (!before.rolloutPath || !before.cwd) {throw new Error("无法核对原会话日志与目录，未自动交接。");}
    const log = await this.journal.read(before.rolloutPath, cutoff);
    const source = this.targetSources.get(id);
    const inherited = source ? (await this.load(source))?.recentUserMessages ?? [] : [];
    const after = await readSessionState(id);
    if (after.rolloutPath !== before.rolloutPath || after.cwd !== before.cwd) {throw new Error("原会话身份或目录已变化，未交接。");}
    return { ...log, id, logPath: before.rolloutPath, cwd: before.cwd, turnId: log.turnId,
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
    return sessionIdSchema.parse(thread?.["id"]);
  }

  /** 保持原页面位置打开新会话；输入原/新 ID；无返回；页面身份或就绪检查失败抛 Error。 */
  private async open(source: string, target: string): Promise<void> {
    const views = await bridgeViews();
    const existing = views.find(view => view.path === `/local/${target}`);
    if (existing?.composerReady) {return;}
    const origin = views.find(view => view.path === `/local/${source}` && view.active) ?? views.find(view => view.path === `/local/${source}`);
    if (!origin) {throw new Error("无法确认原会话所在窗口，未切换页面。");}
    if (origin.surface === "sidebar") {await sidebarSession(target);}
    else {await openSession(target, { column: origin.column });}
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
    const files = await readdir(this.directory).catch((error: NodeJS.ErrnoException) => {if (error.code === "ENOENT") {return [];} throw error;});
    for (const name of files) {
      const parsed = sessionIdSchema.safeParse(name.replace(/\.json$/, ""));
      if (!name.endsWith(".json") || !parsed.success) {continue;}
      const row = await this.load(parsed.data);
      if (row?.targetId) {this.targetSources.set(row.targetId, row.id);}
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
