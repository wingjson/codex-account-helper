import type { RecoveryRecord, SessionState } from "./models";

/** 根据已捕获任务和最新官方状态决定恢复；输入记录/状态；返回继续/丢弃/等待；不抛异常。 */
export function recoveryDecision(
  saved: RecoveryRecord,
  state: SessionState,
): "continue" | "discard" | "wait" {
  if (saved.phase === "confirmed" || ["completed", "archived"].includes(state.outcome)) {
    return "discard";
  }
  if (saved.turnId && state.turnId && saved.turnId !== state.turnId) {
    return "discard";
  }
  // 原轮次仍在运行，不能证明上一次发送已被接受或拒绝。
  if (saved.phase === "sending") {
    return "wait";
  }
  if (state.running === true) {
    return "discard";
  }
  if (state.running === undefined || state.outcome === "unknown") {
    return "wait";
  }
  const paused = state.outcome === "stopped" || state.outcome === "paused";
  if (paused && !saved.pausedByHelper) {
    return "discard";
  }
  if (!paused && state.outcome !== "interrupted") {
    return "wait";
  }
  return saved.turnId && saved.turnId === state.turnId ? "continue" : "wait";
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
