import { record, type SessionState } from "./models";

/** 按事件语义读取会话尾部；输入 JSONL 文本；返回最后轮次状态；忽略截断行，不输出正文。 */
export function transcriptState(
  text: string,
): Pick<SessionState, "outcome" | "turnId" | "quotaLimited" | "quotaLimitedAt" | "lastEventAt"> {
  let outcome: SessionState["outcome"] = "unknown";
  let turnId: string | undefined;
  let failed = false;
  let quotaLimited = false;
  let quotaLimitedAt: number | undefined;
  let lastEventAt: number | undefined;
  for (const line of text.split("\n")) {
    let root: Record<string, unknown> | undefined;
    try {
      root = record(JSON.parse(line) as unknown);
    } catch {
      continue;
    }
    if (root?.["type"] !== "event_msg") {
      continue;
    }
    const payload = record(root["payload"]);
    const type = payload?.["type"];
    const id = payload?.["turn_id"];
    if (typeof type !== "string") {
      continue;
    }
    const timestamp = Date.parse(
      typeof root["timestamp"] === "string" ? root["timestamp"] : "",
    );
    if (
      ["task_started", "turn_started", "turn/started", "turn.started"].includes(
        type,
      )
    ) {
      outcome = "active";
      turnId = typeof id === "string" ? id : undefined;
      failed = false;
      quotaLimited = false;
      quotaLimitedAt = undefined;
      lastEventAt = Number.isFinite(timestamp) ? timestamp : undefined;
    } else if (!id || !turnId || id === turnId) {
      if (typeof id === "string") {
        turnId = id;
      }
      if (Number.isFinite(timestamp) && timestamp <= Date.now() + 60000) {
        lastEventAt = timestamp;
      }
      if (
        [
          "error",
          "task_failed",
          "turn_failed",
          "task_complete",
          "task_completed",
          "turn_aborted",
        ].includes(type)
      ) {
        const limited = /usage_limit|usage limit|quota_exceeded|quota exceeded|rate_limit_exceeded/i.test(
            JSON.stringify([
              root["error"],
              payload?.["error"],
              type === "error" ? payload?.["message"] : undefined,
            ]),
          );
        if (limited) {
          quotaLimited = true;
          if (Number.isFinite(timestamp) && timestamp <= Date.now() + 60000) {
            quotaLimitedAt = Math.max(quotaLimitedAt ?? 0, timestamp);
          }
        }
      }
      if (type === "turn_aborted") {
        // 实测官方 user-stop 使用 reason=interrupted，不能据此当成可恢复中断。
        outcome = quotaLimited ? "interrupted" : "stopped";
      } else if (["task_failed", "turn_failed", "error"].includes(type)) {
        outcome = "interrupted";
        failed = true;
      } else if (
        [
          "task_complete",
          "task_completed",
          "turn/completed",
          "turn.completed",
        ].includes(type)
      ) {
        outcome =
          root["error"] || payload?.["error"] || failed
            ? "interrupted"
            : "completed";
      }
    }
  }
  return { outcome, turnId, quotaLimited, quotaLimitedAt, lastEventAt };
}
