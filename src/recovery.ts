import type { RecoveryRecord } from "./models";
import type { Store } from "./store";
import { withLock } from "./coordination";
import { recoveryDecision, markSending, markConfirmed } from "./recoveryPolicy";
import {
  continueSession,
  discoverSessionIds,
  sessionReady,
  readSessionState,
} from "./sessions";
import { codexHome } from "./sessions";
import { cancelNativeCodexSessionTurn } from "./services/codexNativeSessionStatus";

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
  /** 执行单轮有界采集，隔离不可读旧日志；无输入；返回最新可信额度错误时间或 undefined；全局索引/落盘失败传播。 */
  private async captureOnce(): Promise<number | undefined> {
    let quotaLimitedAt: number | undefined;
    try {
      const ids = await discoverSessionIds();
      const results = await Promise.allSettled(
        ids.map(async (id) => ({ id, state: await readSessionState(id) })),
      );
      const states = results.flatMap((item) =>
        item.status === "fulfilled" ? [item.value] : [],
      );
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
            if (
              this.restoringIds.has(id) ||
              merged.get(id)?.phase === "sending"
            ) {
              continue;
            }
            const previous = merged.get(id);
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
  async prepareReload(): Promise<void> {
    await this.capture();
    for (const saved of await this.store.recovery(this.workspace)) {
      await withLock(this.store.directory, `resume-${saved.id}`, async () => {
        const item = (await this.store.recovery(this.workspace)).find(
          (record) => record.id === saved.id,
        );
        if (item?.phase !== "pending") {
          return;
        }
        const state = await readSessionState(item.id);
        if (state.running === true && state.turnId) {
          const captured = { ...item, turnId: state.turnId };
          await this.replace(markSending(captured));
          let confirmed: boolean;
          try {
            confirmed = await cancelNativeCodexSessionTurn(
              codexHome(),
              item.id,
              state.turnId,
            );
          } catch {
            throw new Error(
              "切号前暂停任务的结果尚未确认，已保留记录，请检查原任务后重试。",
            );
          }
          if (!confirmed) {
            await this.replace(captured);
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
                this.notice(
                  "有一项恢复的发送结果尚未确认，已保留记录，请查看原任务。",
                );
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
                this.notice("原任务状态尚未确认，恢复记录已保留。");
                return;
              }
              item = markSending(item);
              const selected = item;
              await this.replace(selected);
              let acceptedTurn: string | undefined;
              const started = await continueSession(item.id, state, (turn) => {
                acceptedTurn = turn;
              });
              if (!started) {
                await this.replace({ ...selected, phase: "pending" });
                this.notice("未找到原任务的官方运行窗口，恢复记录已保留。");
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
          this.notice(
            "一项任务恢复未确认，请查看原会话；记录已保留，不会重复发送。",
          );
        } finally {
          this.restoringIds.delete(original.id);
        }
      }
      if (resumed) {
        this.notice(`已继续 ${resumed} 个原任务。`);
      }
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
