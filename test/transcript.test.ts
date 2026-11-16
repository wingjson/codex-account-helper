import { it, expect } from "vitest";
import { transcriptState } from "../src/transcript";
const line = (type: string, extra = {}) =>
  JSON.stringify({
    type: "event_msg",
    payload: { type, turn_id: "turn-a", ...extra },
  });
it("真实事件与用户文字分开，完成事件携带失败不能误判完成", () => {
  expect(
    transcriptState([line("task_started"), line("task_complete")].join("\n"))
      .outcome,
  ).toBe("completed");
  expect(
    transcriptState(
      [
        line("task_started"),
        line("task_complete", { error: { message: "capacity" } }),
      ].join("\n"),
    ).outcome,
  ).toBe("interrupted");
  expect(
    transcriptState(
      JSON.stringify({
        type: "response_item",
        payload: { type: "message", content: "task_complete" },
      }),
    ).outcome,
  ).toBe("unknown");
});
it("停止事件保持停止，旧轮次的结束事件不覆盖新轮次", () => {
  expect(
    transcriptState(
      [
        line("task_started"),
        line("turn_aborted", { reason: "user_requested" }),
      ].join("\n"),
    ).outcome,
  ).toBe("stopped");
  expect(
    transcriptState([line("task_started"), line("turn_aborted")].join("\n"))
      .outcome,
  ).toBe("stopped");
  const state = transcriptState(
    [
      line("task_started"),
      line("task_started", { turn_id: "turn-b" }),
      line("task_complete"),
    ].join("\n"),
  );
  expect(state.outcome).toBe("active");
  expect(state.turnId).toBe("turn-b");
});

it("额度错误保留其真实时间，不被同轮后续普通事件变成新错误", () => {
  const at = Date.now() - 20000;
  const event = (offset: number, type: string, extra = {}) => JSON.stringify({
    timestamp: new Date(at + offset).toISOString(), type: "event_msg",
    payload: { type, turn_id: "turn-a", ...extra },
  });
  const state = transcriptState([
    event(-1000, "task_started"),
    event(0, "task_complete", { error: { code: "usage_limit_reached" } }),
    event(10000, "token_count"),
  ].join("\n"));
  expect(state).toMatchObject({ outcome: "interrupted", quotaLimited: true, quotaLimitedAt: at, lastEventAt: at + 10000 });
  expect(transcriptState([
    event(0, "task_complete", { error: { code: "usage_limit_reached" } }),
    event(10000, "task_started", { turn_id: "turn-b" }),
  ].join("\n"))).toMatchObject({ quotaLimited: false, quotaLimitedAt: undefined });
});

it("缺少时间或未来时间的额度错误不提供可触发自动查询的时间", () => {
  const state = transcriptState(line("error", { message: "usage_limit_reached" }));
  expect(state.quotaLimited).toBe(true);
  expect(state.quotaLimitedAt).toBeUndefined();
  const future = transcriptState(JSON.stringify({ type: "event_msg", timestamp: new Date(Date.now() + 120000).toISOString(),
    payload: { type: "error", message: "usage_limit_reached" } }));
  expect(future.quotaLimitedAt).toBeUndefined();
});
