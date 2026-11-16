import type { RecoveryRecord, SessionState } from "./models";

/** 根据已捕获任务和最新官方状态决定恢复；输入记录/状态；返回继续/丢弃/等待；不抛异常。 */
export function recoveryDecision(
  saved: RecoveryRecord,
  state: SessionState,
): "continue" | "discard" | "wait" {
  if (
    state.running === true ||
    ["completed", "archived"].includes(state.outcome)
  ) {
    return "discard";
  }
  if (saved.phase === "confirmed") {
    return "discard";
  }
  if (saved.turnId && state.turnId && saved.turnId !== state.turnId) {
    return "discard";
  }
  if (
    saved.phase === "sending" ||
    state.running === undefined ||
    state.outcome === "unknown"
  ) {
    return "wait";
  }
  if (["stopped", "paused"].includes(state.outcome)) {
    return saved.pausedByHelper && saved.turnId && saved.turnId === state.turnId
      ? "continue"
      : "discard";
  }
  return state.outcome === "interrupted" ? "continue" : "wait";
}
/** 在网络请求前标记发送中；输入原记录；返回新记录；不抛异常。 */
export function markSending(saved: RecoveryRecord): RecoveryRecord {
  return { ...saved, phase: "sending" };
}
/** 仅确认到官方 turnId 才标记成功；输入发送记录和 turnId；返回新记录；不抛异常。 */
export function markConfirmed(
  saved: RecoveryRecord,
  turnId: string,
): RecoveryRecord {
  return { ...saved, phase: "confirmed", acceptedTurnId: turnId };
}
