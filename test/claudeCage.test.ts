import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { prepareCageBrief, restoreCageCriteria, simplifiedCageText, traditionalCageText } from "../src/agents/cageBrief";
import { cageAccount, cageAllowance, cageStreamReachedReserve } from "../src/agents/adapters/cageQuota";
import type { RunInput } from "../src/agents/contracts";
import { workerRequest } from "./agentFixtures";

const { task } = workerRequest("C:/Users/TestOwner/PrivateProject", "claude", "reviewer");
task.goal = "LOCAL_USER_ONLY";
task.scope = ["local-private-file.txt"];
task.criteria = [{ id: "private-acceptance-id", description: "LOCAL_CRITERION_ONLY" }];

function input(cageBrief?: string): RunInput {
  return { taskId: task.id, role: "reviewer2", stepKey: "review", expectedRevision: 1, afterRunId: randomUUID(), prompt: "PRIVATE_HANDOFF", cageBrief };
}

it("sends only the explicitly prepared brief and aliases criteria locally", () => {
  const text = prepareCageBrief(task, input("请检查执行结果，并指出缺少的验证。"));
  expect(text).toContain("請檢查執行結果，並指出缺少的驗證。");
  expect(text).toContain("句型、用詞和請託方式都要像臺灣軟體團隊的日常交接");
  expect(text).toContain("審查意見也沿用這個語氣");
  expect(text).toContain("想請你幫忙看一下這份交接摘要");
  expect(text).toBe(traditionalCageText(text));
  for (const detail of [task.project.root, task.goal, task.scope[0], task.criteria[0].id, task.criteria[0].description, "PRIVATE_HANDOFF"]) {
    expect(text).not.toContain(detail);
  }
  expect(restoreCageCriteria(task, [{ criterionId: "C1" }])).toEqual([{ criterionId: "private-acceptance-id" }]);
  expect(() => restoreCageCriteria(task, [{ criterionId: "C2" }])).toThrow();
});

it("uses Taiwan software terms while keeping technical identifiers intact", () => {
  const text = prepareCageBrief(task, input("检查项目软件的默认设置、数据库和代码，并记录 Node.js 返回的信息。"));
  expect(text).toContain("檢查專案軟體的預設設定、資料庫和程式碼，並記錄 Node.js 返回的資訊。");
});

it("rejects Chinese project identifiers before and after Taiwan word conversion", () => {
  const chineseProject = { ...task, project: { ...task.project, root: "C:/Users/TestOwner/軟件資料同步" } };
  for (const label of ["軟件資料同步", "軟體資料同步"]) {
    expect(() => prepareCageBrief(chineseProject, input("請檢查 " + label + " 的結果。"))).toThrow();
  }
});

it.each([undefined, "English only", "查看 C:\\Users\\TestOwner", "檢查 /home/testowner/key", "連到 https://internal.example", "查看 PrivateProject 專案"])(
  "blocks the request before starting Cage when no safe Traditional Chinese brief is available (%s)",
  brief => expect(() => prepareCageBrief(task, input(brief))).toThrow(),
);


it.each([
  "我目前在某某市，請看草稿。", "所在地：某某地，請驗收。", "使用者的時區是 UTC+8，請檢查。",
  "我住在某地，請檢查。", "我的城市是某處。", "請檢查，location: Example City。",
])("rejects location information before Cage receives a brief (%s)", cageBrief => {
  expect(() => prepareCageBrief(task, input(cageBrief))).toThrow(/位置/);
});

it("converts Taiwan-style findings to Simplified Chinese without changing criterion IDs or technical names", () => {
  const text = simplifiedCageText('{"findings":[{"criterionId":"C1","description":"確認軟體設定與資料庫，並驗證 Node.js"}]}');
  expect(JSON.parse(text).findings).toEqual([{ criterionId: "C1", description: "确认软件设置与数据库，并验证 Node.js" }]);
});

const now = 120000;
function reported(five: number, week: number, observed = now) {
  return { status: "completed", data: { detection_status: "ready", accounts: [{ id: "a".repeat(24), profile_id: "default", source: "default", enabled: true, status: "ready", usage_status: "reported",
    quota: { observed_at: observed, five_hour: { used_percentage: five, resets_at: now + 3600 }, seven_day: { used_percentage: week, resets_at: now + 86400 } },
  }] } };
}

it("reads the managed account when the unrelated default login is signed out", () => {
  const response = reported(0, 0);
  response.data.detection_status = "signed_out";
  Object.assign(response.data.accounts[0], { source: "managed", profile_id: "b".repeat(24) });
  expect(cageAccount(response)).toMatchObject({ id: "a".repeat(24), profileId: "b".repeat(24) });
  expect(cageAllowance(response, now)).toBe("available");
  response.data.accounts[0].quota.seven_day.used_percentage = 80;
  expect(cageAllowance(response, now)).toBe("reserved");
});

it("keeps quota tied to the selected account and rejects ambiguous or unsafe login profiles", () => {
  const response = reported(0, 0);
  Object.assign(response.data.accounts[0], { source: "managed", profile_id: "b".repeat(24) });
  response.data.accounts.push({ ...response.data.accounts[0], id: "c".repeat(24), profile_id: "d".repeat(24) });
  expect(cageAccount(response)).toBeUndefined();
  expect(cageAllowance(response, now)).toBe("unknown");
  expect(cageAllowance(response, now, "a".repeat(24))).toBe("available");
  response.data.accounts.shift();
  expect(cageAllowance(response, now, "a".repeat(24))).toBe("unknown");
  response.data.accounts[0].profile_id = "../../other-account";
  expect(cageAccount(response)).toBeUndefined();
});

it("reserves 20 percent of either Cage quota and refuses stale or missing data", () => {
  expect(cageAllowance(reported(79.9, 79.9), now)).toBe("available");
  expect(cageAllowance(reported(80, 1), now)).toBe("reserved");
  expect(cageAllowance(reported(0, 80), now)).toBe("reserved");
  expect(cageAllowance(reported(0, 0, now - 76), now)).toBe("unknown");
  expect(cageAllowance(reported(0, NaN), now)).toBe("unknown");
  expect(cageAllowance({ status: "completed", data: { accounts: [] } }, now)).toBe("unknown");
});

it("accepts a freshly reported unused Cage window without a reset date", () => {
  const response = reported(0, 50);
  const five = response.data.accounts[0].quota.five_hour;
  five.resets_at = 0;
  expect(cageAllowance(response, now)).toBe("available");
  response.data.accounts[0].quota.seven_day.used_percentage = 80;
  expect(cageAllowance(response, now)).toBe("reserved");
  five.used_percentage = 1;
  expect(cageAllowance(response, now)).toBe("unknown");
});

it("recognizes Claude's live five-hour and weekly reserve warnings", () => {
  for (const rateLimitType of ["five_hour", "seven_day", "seven_day_sonnet"]) {
    expect(cageStreamReachedReserve({ type: "rate_limit_info", rate_limit_info: { rateLimitType, utilization: 0.8 } })).toBe(true);
    expect(cageStreamReachedReserve({ type: "rate_limit_event", rate_limit_info: { rateLimitType, utilization: 0.79 } })).toBe(false);
  }
});
