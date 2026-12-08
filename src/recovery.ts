import type { RecoveryRecord } from "./models";
import type { Store } from "./store";
import { withLock } from "./coordination";
import { recoveryDecision, markSending, markConfirmed } from "./recoveryPolicy";
import {
  continueSession,
  discoverSessionIds,
  sessionReady,
  readSessionState,
  pauseSession,
} from "./sessions";
import { NativeTurnNotSent } from "./services/codexNativeSessionStatus";

/** 当前工作区的持久化恢复队列；只操作官方会话，不创建替代任务。 */
export class Recovery {
  private captureWork: Promise<number | undefined> | undefined;
  private readonly activeSince = Date.now() - 120000;
  private restoring = false;
  private readonly restoringIds = new Set<string>();
  /** 输入独立账号库/工作区键/中文状态回调；创建恢复器；无返回；不抛约定异常。 */
  constructor(
    private readonly store: Pick<
      Store,
      "directory" | "recovery" | "saveRecovery"
    >,
    readonly workspace: string,
    private readonly notice: (text: string) => void,
  ) {}
  /** 读取本工作区恢复数；无参数；返回计数；存储错误传播。 */
  async count(): Promise<number> {
    return (await this.store.recovery(this.workspace)).length;
  }
  /** 检查明确尚未提交的恢复项；无输入；有 pending 返回 true；存储错误传播，sending 不自动重发。 */
  async retryable(): Promise<boolean> {
    return (await this.store.recovery(this.workspace)).some(item => item.phase === "pending");
  }
  /** 捕获经官方确认的运行任务；无参数；返回本轮可恢复会话最新明确额度错误时间（毫秒），没有时 undefined；数据库/持久化失败传播。 */
  capture(): Promise<number | undefined> {
    if (!this.captureWork) {
      const work = this.captureOnce().finally(() => {
        if (this.captureWork === work) {
          this.captureWork = undefined;
        }
      });
      this.captureWork = work;
    }
    return this.captureWork;
  }
  /** 立即记录本窗口已确认的新轮次；输入会话、轮次及原生事件的毫秒时间；无返回；文件错误传播。 */
  async captureStarted(id: string, turnId: string, observedAt: number): Promise<void> {
    await withLock(this.store.directory, `resume-${id}`, () =>
      withLock(this.store.directory, `recovery-${this.workspace}`, async () => {
        const saved = await this.store.recovery(this.workspace);
        const previous = saved.find(item => item.id === id);
        if (previous && (previous.turnId === turnId || (previous.observedAt ?? 0) > observedAt)) {return;}
        await this.store.saveRecovery(this.workspace, [
          ...saved.filter(item => item.id !== id),
          {id, workspace: this.workspace, turnId, observedAt, phase: "pending"},
        ]);
      }));
  }
  /** 执行单轮有界采集，隔离不可读旧日志；无输入；返回最新可信额度错误时间或 undefined；全局索引/落盘失败传播。 */
  private async captureOnce(requiredIds?: readonly string[]): Promise<number | undefined> {
    const observedAt = Date.now();
    let quotaLimitedAt: number | undefined;
    try {
      const ids = requiredIds ?? await discoverSessionIds();
      const results = await Promise.allSettled(
        ids.map(async (id) => ({ id, state: await readSessionState(id) })),
      );
      const states = results.flatMap((item) =>
        item.status === "fulfilled" ? [item.value] : [],
      );
      if (requiredIds && (states.length !== ids.length || states.some(({state}) =>
        state.outcome !== "archived" && (state.running === undefined || state.running && !state.turnId)))) {
        throw new Error("无法核对每个原任务的运行状态，已停止切号和重载，保留原页面。");
      }
      if (states.length < results.length) {
        this.notice("部分旧会话状态不可读，已保留其它可确认任务。");
      }
      await withLock(
        this.store.directory,
        `recovery-${this.workspace}`,
        async () => {
          const saved = await this.store.recovery(this.workspace);
          const merged = new Map(saved.map((item) => [item.id, item]));
          for (const { id, state } of states) {
            const previous = merged.get(id);
            if (
              this.restoringIds.has(id) ||
              (previous?.observedAt ?? 0) > observedAt ||
              previous?.phase === "sending" && (!previous.turnId || !state.turnId || previous.turnId === state.turnId)
            ) {
              continue;
            }
            // 后续官方轮次已经存在时，旧发送不会再重放；正在执行的新轮次重新捕获。
            if (previous?.phase === "sending") {merged.delete(id);}
            if (
              previous?.pausedByHelper &&
              previous.turnId === state.turnId &&
              ["stopped", "paused", "interrupted"].includes(state.outcome)
            ) {
              continue;
            }
            const errorAt = state.quotaLimitedAt;
            const limited = state.outcome === "interrupted" && state.quotaLimited === true &&
              typeof errorAt === "number" && Number.isFinite(errorAt) &&
              errorAt >= this.activeSince && errorAt <= Date.now() + 60000;
            if (limited) {quotaLimitedAt = Math.max(quotaLimitedAt ?? 0, errorAt);}
            if (state.running === true || limited) {
              merged.set(id, {
                id,
                workspace: this.workspace,
                turnId: state.turnId,
                observedAt,
                phase: "pending",
              });
            } else if (
              ["completed", "stopped", "paused", "archived"].includes(
                state.outcome,
              )
            ) {
              merged.delete(id);
            }
          }
          await this.store.saveRecovery(this.workspace, [...merged.values()]);
        },
      );
      return quotaLimitedAt;
    } finally {
      /* 已保存的恢复记录不因某条日志读取失败而清空。 */
    }
  }
  /** 切号前暂停确认过的运行轮次；无输入；持久化确由助手暂停的标记；不确定结果保留记录并抛中文 Error。 */
  async prepareReload(viewIds?: readonly string[]): Promise<void> {
    await this.captureWork;
    // 用刚保存的同一份页面清单核对并持久化，否则第二次探测或之前的后台采样可能漏掉窗口。
    await this.captureOnce([...new Set(viewIds ?? await discoverSessionIds())]);
    for (const saved of await this.store.recovery(this.workspace)) {
      await withLock(this.store.directory, `resume-${saved.id}`, async () => {
        const item = (await this.store.recovery(this.workspace)).find(
          (record) => record.id === saved.id,
        );
        if (!item) {
          return;
        }
        const state = await readSessionState(item.id);
        if (item.phase !== "pending") {
          if (state.running === true) {throw new Error("原任务上次暂停或恢复的结果尚未确认，已停止本次切号和重载。");}
          if (recoveryDecision(item, state) === "discard") {await this.remove(item.id);}
          return;
        }
        if (state.running === true && state.turnId) {
          const captured = { ...item, turnId: state.turnId };
          await this.replace(markSending(captured));
          let confirmed: boolean;
          try {
            confirmed = await pauseSession(item.id, state);
          } catch (error) {
            if (error instanceof NativeTurnNotSent) {await this.replace(captured);}
            throw new Error(
              "切号前暂停任务的结果尚未确认，已保留记录，请检查原任务后重试。",
            );
          }
          if (!confirmed) {
            await this.replace(captured);
            const latest = await readSessionState(item.id);
            if (latest.running === false && recoveryDecision(captured, latest) === "discard") {await this.remove(item.id); return;}
            throw new Error("官方未确认暂停原任务，本次重载已停止。");
          }
          await this.replace({ ...captured, pausedByHelper: true });
        } else if (recoveryDecision(item, state) === "discard") {
          await this.remove(item.id);
        }
      });
    }
  }
  /** 重载后恢复持久化任务；无参数；返回成功恢复数；失败保留记录并回调中文状态。 */
  async restore(): Promise<number> {
    if (this.restoring) {
      return 0;
    }
    this.restoring = true;
    let resumed = 0;
    let failure: string | undefined;
    try {
      const saved = await this.store.recovery(this.workspace);
      for (const original of saved) {
        this.restoringIds.add(original.id);
        try {
          await withLock(
            this.store.directory,
            `resume-${original.id}`,
            async () => {
              const items = await this.store.recovery(this.workspace);
              let item = items.find((value) => value.id === original.id);
              if (!item) {
                return;
              }
              let state = await readSessionState(item.id);
              if (recoveryDecision(item, state) === "discard") {
                await this.remove(item.id);
                return;
              }
              if (item.phase === "sending") {
                failure = "有一项恢复的发送结果尚未确认，已保留记录，请查看原任务。";
                this.notice(failure);
                return;
              }
              await sessionReady(item.id);
              state = await readSessionState(item.id);
              const decision = recoveryDecision(item, state);
              if (decision === "discard") {
                await this.remove(item.id);
                return;
              }
              if (decision !== "continue") {
                failure = "原任务状态尚未确认，恢复记录已保留。";
                this.notice(failure);
                return;
              }
              item = markSending(item);
              const selected = item;
              await this.replace(selected);
              let acceptedTurn: string | undefined;
              let started: boolean;
              try {
                started = await continueSession(item.id, state, (turn) => {acceptedTurn = turn;});
              } catch (error) {
                if (error instanceof NativeTurnNotSent) {await this.replace({...selected, phase: "pending"});}
                throw error;
              }
              if (!started) {
                await this.replace({ ...selected, phase: "pending" });
                failure = "未找到原任务的官方运行窗口，恢复记录已保留。";
                this.notice(failure);
                return;
              }
              if (!acceptedTurn) {
                throw new Error("官方没有确认新的轮次，未重复发送。");
              }
              await this.replace(markConfirmed(selected, acceptedTurn));
              await this.remove(item.id);
              resumed++;
            },
          );
        } catch {
          failure = "一项任务恢复尚未确认，记录已保留；未提交的任务会在窗口就绪后自动继续。";
          this.notice(failure);
        } finally {
          this.restoringIds.delete(original.id);
        }
      }
      if (resumed) {
        this.notice(`已继续 ${resumed} 个原任务。`);
      }
      if (failure) {throw new Error(failure);}
      return resumed;
    } finally {
      this.restoring = false;
    }
  }
  /** 串行替换一项持久化记录；输入记录；无返回；文件错误传播。 */
  private async replace(item: RecoveryRecord): Promise<void> {
    await withLock(
      this.store.directory,
      `recovery-${this.workspace}`,
      async () => {
        const items = await this.store.recovery(this.workspace);
        await this.store.saveRecovery(
          this.workspace,
          items.map((value) => (value.id === item.id ? item : value)),
        );
      },
    );
  }
  /** 串行移除已确认完成的恢复项；输入会话 ID；无返回；文件错误传播。 */
  private async remove(id: string): Promise<void> {
    await withLock(
      this.store.directory,
      `recovery-${this.workspace}`,
      async () =>
        this.store.saveRecovery(
          this.workspace,
          (await this.store.recovery(this.workspace)).filter(
            (item) => item.id !== id,
          ),
        ),
    );
  }
}
