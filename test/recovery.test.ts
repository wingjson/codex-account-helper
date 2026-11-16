import { it, expect } from "vitest";
import {
  recoveryDecision,
  markSending,
  markConfirmed,
} from "../src/recoveryPolicy";

const record = {
  id: "test-session",
  workspace: "/test",
  turnId: "old-turn",
  phase: "pending" as const,
};
it("只继续已确认未完成的原会话", () => {
  expect(
    recoveryDecision(record, {
      running: false,
      outcome: "interrupted",
      turnId: "old-turn",
    }),
  ).toBe("continue");
  for (const outcome of [
    "completed",
    "stopped",
    "paused",
    "archived",
  ] as const) {
    expect(
      recoveryDecision(record, { running: false, outcome, turnId: "old-turn" }),
    ).toBe("discard");
  }
});
it("原任务已运行或产生新轮次不再发送继续", () => {
  expect(
    recoveryDecision(record, {
      running: true,
      outcome: "active",
      turnId: "old-turn",
    }),
  ).toBe("discard");
  expect(
    recoveryDecision(record, {
      running: false,
      outcome: "interrupted",
      turnId: "new-turn",
    }),
  ).toBe("discard");
});
it("状态未知或发送结果不确定时保留记录、不重发", () => {
  expect(recoveryDecision(record, { outcome: "unknown" })).toBe("wait");
  const sending = markSending(record);
  expect(
    recoveryDecision(sending, {
      running: false,
      outcome: "interrupted",
      turnId: "old-turn",
    }),
  ).toBe("wait");
  expect(markConfirmed(sending, "accepted-turn").phase).toBe("confirmed");
});
