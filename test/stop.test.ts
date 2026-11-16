import { it, expect } from "vitest";
import { recoveryDecision } from "../src/recoveryPolicy";
import { transcriptState } from "../src/transcript";
it("真实官方 user-stop 的 interrupted 原因属于主动停止", () => {
  const line = JSON.stringify({
    type: "event_msg",
    payload: { type: "turn_aborted", turn_id: "turn-a", reason: "interrupted" },
  });
  expect(transcriptState(line).outcome).toBe("stopped");
});
it("仅明确由助手暂停的相同轮次可以继续，用户停止不重启", () => {
  const record = {
    id: "test",
    workspace: "test",
    turnId: "turn-a",
    phase: "pending" as const,
  };
  const state = {
    running: false,
    outcome: "stopped" as const,
    turnId: "turn-a",
  };
  expect(recoveryDecision(record, state)).toBe("discard");
  expect(recoveryDecision({ ...record, pausedByHelper: true }, state)).toBe(
    "continue",
  );
});
