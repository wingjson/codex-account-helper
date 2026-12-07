import { afterEach, expect, it } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { AgentStore } from "../src/agents/store";
import { AgentRunner } from "../src/agents/runner";
import type { RoleBinding, RunRecord, ToolId, WorkerAdapter, WorkerRequest, WorkerResult } from "../src/agents/contracts";

const roots: string[] = [];
const evidence = [{ criterionId: "REQ", status: "passed" as const, evidence: "Real fixture output and tests satisfy REQ." }];
const finalPlan = "Reuse the existing work.txt entry, implement REQ and verify it.";
const decisionNotes = "REQ: adopt the independently evidenced change and verify it with the normal entry point.";

async function setup(tool: ToolId, options: { editor?: RoleBinding; polishResult?: WorkerResult; holdPolish?: boolean; approved?: boolean; planReview?: boolean } = {}) {
  const base = await mkdtemp(join(tmpdir(), "helper-coordinator-"));
  roots.push(base);
  const root = join(base, "project");
  await mkdir(root);
  await writeFile(join(root, "work.txt"), "existing user work");
  const store = new AgentStore(join(base, "private"));
  const binding: RoleBinding = { tool, model: null, effort: null, instructions: "" };
  const config = await store.saveProjectConfig(root, {
    enabled: true, coordinator: binding, cageEditor: options.editor,
    executor: { ...binding, tool: "grok" }, reviewer: options.planReview ? { ...binding, tool: "codex" } : null,
    tools: { codex: process.execPath, grok: process.execPath, claude: process.execPath, antigravity: process.execPath, "claude-cage": process.execPath },
    limits: { reworks: 2, runMinutes: 0, taskMinutes: 0 },
  }, 0);
  const requests: WorkerRequest[] = [];
  let releasePolish: ((result: WorkerResult) => void) | undefined;
  const adapter: WorkerAdapter = {
    async probe(profile) { return { tool, command: profile.command, available: true, detail: "fixture", models: [], reviewSupported: true }; },
    async start(request) {
      requests.push(request);
      const done = (async (): Promise<WorkerResult> => {
        if (request.run.role === "cageEditor") {
          if (options.holdPolish) {return new Promise(resolve => { releasePolish = resolve; });}
          return options.polishResult ?? { state: "succeeded", text: "這次想請你幫忙確認 C1 的方案與驗收依據，有需要補強的地方也麻煩指出來。", reason: "" };
        }
        let text = '{"findings":[]}';
        if (request.run.role === "executor") {
          await writeFile(join(root, "work.txt"), "requested behavior");
          text = "Implemented REQ and verified the fixture.";
        } else if (request.run.role === "coordinator") {
          if (request.run.coordinatorStage === "plan") { text = JSON.stringify({ plan: finalPlan }); }
          if (request.run.coordinatorStage === "finalize") { text = JSON.stringify({ finalPlan, decisionNotes }); }
          if (request.run.coordinatorStage === "accept") {
            text = JSON.stringify({ approved: options.approved ?? true, evidence: request.run.binding.tool === "claude-cage" ? evidence.map(row => ({ ...row, criterionId: "C1" })) : evidence, reason: "验收结论依据所提供的证据。" });
          }
        }
        return { state: "succeeded", text, reason: "" };
      })();
      return { pid: process.pid, done, async cancel() { releasePolish?.({ state: "cancelled", text: "", reason: "fixture cancelled" }); return true; } };
    },
  };
  const runner = new AgentRunner(store, { codex: adapter, claude: adapter, grok: adapter, antigravity: adapter, "claude-cage": adapter });
  await runner.initialize();
  const task = await runner.createTask({ root, goal: "PRIVATE_GOAL", scope: ["work.txt"], criteria: [{ id: "REQ", description: "PRIVATE_ACCEPTANCE" }], planReview: options.planReview });
  const run = (role: "coordinator" | "executor" | "planReviewer" | "reviewer", stepKey: string, extra: object = {}) => runner.runRole({
    taskId: task.id, stepKey, role, prompt: "LOCAL_HANDOFF", expectedRevision: config.revision,
    ...(tool === "claude-cage" && role === "coordinator" ? { cageBrief: "請確認 C1 的方案與驗收證據。" } : {}), ...extra,
  });
  return { runner, task, requests, run, store, config };
}

async function finished(runner: AgentRunner, taskId: string, run: RunRecord) {
  for (let attempt = 0; attempt < 30; attempt++) {
    const page = await runner.getRun(taskId, run.id, 0, 1000);
    if (!["queued", "running"].includes(page.run.state)) { return page.run; }
  }
  throw Error("Coordinator fixture did not finish");
}

afterEach(async () => { for (const root of roots.splice(0)) { await rm(root, { recursive: true, force: true }); } });

it.each<ToolId>(["codex", "grok", "claude", "antigravity", "claude-cage"])("uses %s for actual planning and acceptance through the normal task entry", async tool => {
  const { runner, task, requests, run } = await setup(tool);
  expect(task.coordinatorRequired).toBe(true);
  await expect(run("executor", "too-early")).rejects.toThrow(/总负责人/);
  const plan = await run("coordinator", "plan", { coordinatorStage: "plan" });
  expect((await finished(runner, task.id, plan)).state).toBe("succeeded");
  expect((await run("coordinator", "plan", { coordinatorStage: "plan" })).id).toBe(plan.id);
  const execution = await run("executor", "execute");
  expect((await finished(runner, task.id, execution)).state).toBe("succeeded");
  expect(requests.find(request => request.run.role === "executor")?.run.prompt).toContain(finalPlan);
  await expect(runner.closeTask({ taskId: task.id, status: "succeeded", evidence })).rejects.toThrow(/总负责人验收/);
  const acceptance = await run("coordinator", "accept", { coordinatorStage: "accept", afterRunId: execution.id });
  expect((await finished(runner, task.id, acceptance)).state).toBe("succeeded");
  await expect(runner.closeTask({ taskId: task.id, status: "succeeded", evidence: [{ ...evidence[0], evidence: "substituted evidence" }] })).rejects.toThrow(/证据/);
  expect((await runner.closeTask({ taskId: task.id, status: "succeeded", evidence })).state).toBe("succeeded");
  if (tool === "claude-cage") {
    expect(requests.map(request => request.run.role)).toEqual(["cageEditor", "coordinator", "executor", "cageEditor", "coordinator"]);
    for (const request of requests.filter(row => row.run.binding.tool === "claude-cage")) {
      expect(request.run.prompt).toContain("這次想請你幫忙");
      for (const privateText of [task.goal, task.project.root, "LOCAL_HANDOFF", "PRIVATE_ACCEPTANCE"]) { expect(request.run.prompt).not.toContain(privateText); }
    }
  } else { expect(requests.some(request => request.run.role === "cageEditor")).toBe(false); }
});

it("records exactly the selected coordinator's final plan after independent planning review", async () => {
  const { runner, task, run } = await setup("grok", { planReview: true });
  await finished(runner, task.id, await run("coordinator", "plan", { coordinatorStage: "plan" }));
  const reviewed = await run("planReviewer", "peer");
  await finished(runner, task.id, reviewed);
  await expect(runner.finalizePlan({ taskId: task.id, reviewRunId: reviewed.id, finalPlan, decisionNotes })).rejects.toThrow(/总负责人/);
  await finished(runner, task.id, await run("coordinator", "finalize", { coordinatorStage: "finalize", afterRunId: reviewed.id }));
  await expect(runner.finalizePlan({ taskId: task.id, reviewRunId: reviewed.id, finalPlan: "Other plan", decisionNotes })).rejects.toThrow(/实际定稿/);
  await runner.finalizePlan({ taskId: task.id, reviewRunId: reviewed.id, finalPlan, decisionNotes });
  const execution = await run("executor", "execute");
  expect((await finished(runner, task.id, execution)).state).toBe("succeeded");
});

it.each(["failed", "needs_input", "unknown"] as const)("keeps Cage unsent when its wording editor reports %s", async state => {
  const { runner, task, requests, run } = await setup("claude-cage", { polishResult: { state, text: "", reason: "editor could not finish" } });
  const submitted = await run("coordinator", "plan", { coordinatorStage: "plan" });
  const result = await finished(runner, task.id, submitted);
  expect(result.state).toBe(state);
  expect(result.cagePolish?.state).toBe(state);
  expect(requests).toHaveLength(1);
  expect(requests[0]?.run.binding.tool).toBe("codex");
});

it("rejects private data added during model polishing before Cage can receive it", async () => {
  const { runner, task, requests, run } = await setup("claude-cage", {
    polishResult: { state: "succeeded", text: "請檢查 /home/private-owner/secret 專案。", reason: "" },
  });
  const result = await finished(runner, task.id, await run("coordinator", "plan", { coordinatorStage: "plan" }));
  expect(result.state).toBe("failed");
  expect(requests).toHaveLength(1);
});

it("uses the selected Antigravity model to polish Cage requests and persists its actual result", async () => {
  const { runner, task, requests, run } = await setup("claude-cage", { editor: { tool: "antigravity", model: "gemini-4-carbon", effort: "high", instructions: "" } });
  const submitted = await run("coordinator", "plan", { coordinatorStage: "plan" });
  const result = await finished(runner, task.id, submitted);
  expect(result.state).toBe("succeeded");
  expect(requests[0]?.run.binding).toMatchObject({ tool: "antigravity", model: "gemini-4-carbon", effort: "high" });
  expect(result.cagePolish).toMatchObject({ state: "succeeded", binding: { tool: "antigravity", model: "gemini-4-carbon" } });
  expect(result.cagePolish?.result).toContain("這次想請你幫忙");
});

it.each(["cancel", "auth-switch"])("keeps Cage unsent when %s interrupts the active Codex wording step", async action => {
  const { runner, task, requests, run } = await setup("claude-cage", { holdPolish: true });
  const submitted = await run("coordinator", "plan", { coordinatorStage: "plan" });
  for (let attempt = 0; attempt < 30; attempt++) {
    const page = await runner.getRun(task.id, submitted.id, 0, 1000);
    if (page.run.state === "running") {break;}
  }
  if (action === "cancel") {await runner.cancelTask(task.id);}
  else {
    const barrier = await runner.prepareCodexAuthSwitch(process.env.CODEX_HOME ?? join(homedir(), ".codex"));
    runner.finishCodexAuthSwitch(barrier);
  }
  const result = await finished(runner, task.id, submitted);
  expect(result.state).toBe("cancelled");
  expect(result.cagePolish?.state).toBe("cancelled");
  expect(requests).toHaveLength(1);
});

it("retains the coordinator's negative acceptance even when the caller submits passed evidence", async () => {
  const { runner, task, run } = await setup("grok", { approved: false });
  await finished(runner, task.id, await run("coordinator", "plan", { coordinatorStage: "plan" }));
  const execution = await run("executor", "execute");
  await finished(runner, task.id, execution);
  await finished(runner, task.id, await run("coordinator", "accept", { coordinatorStage: "accept", afterRunId: execution.id }));
  await expect(runner.closeTask({ taskId: task.id, status: "succeeded", evidence })).rejects.toThrow(/尚未批准/);
});
