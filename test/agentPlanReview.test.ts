import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { AgentStore } from '../src/agents/store';
import { AgentRunner } from '../src/agents/runner';
import { emptySettings, type RoleBinding, type WorkerAdapter, type WorkerRequest, type WorkerResult } from '../src/agents/contracts';

const roots: string[] = [];
const binding: RoleBinding = { tool: 'codex', model: null, effort: null, instructions: '' };
const finalPlan = 'Implement the requested C1 behavior in work.txt and run the scoped acceptance checks.';
const decisionNotes = 'No blocking findings; retain the requested scope and verify C1 before acceptance.';
const blocking = { criterionId: 'C1', severity: 'blocking' as const, description: 'The plan omits failure handling.', evidence: 'Draft only describes the success path.' };

async function setup(options: { planReview?: boolean; reviewer?: RoleBinding | null; planReviewer?: RoleBinding | null; planReviewer2?: RoleBinding | null; hold?: boolean; noSession?: boolean; results?: WorkerResult[]; reworks?: number } = {}) {
  const base = await mkdtemp(join(tmpdir(), 'helper-plan-review-')); roots.push(base);
  const root = join(base, 'project'); await mkdir(root); await writeFile(join(root, 'work.txt'), 'existing user content');
  const store = new AgentStore(join(base, 'private'));
  const config = await store.saveProjectConfig(root, {
    ...emptySettings(), enabled: true, executor: { ...binding, tool: 'grok' },
    reviewer: options.reviewer === undefined ? binding : options.reviewer,
    ...(Object.hasOwn(options, 'planReviewer') ? { planReviewer: options.planReviewer } : {}),
    ...(options.planReviewer2 ? { planReviewer2: options.planReviewer2 } : {}),
    tools: { codex: process.execPath, claude: process.execPath, grok: process.execPath, "claude-cage": process.execPath },
    limits: { reworks: options.reworks ?? 2, runMinutes: 0, taskMinutes: 0 },
  }, 0);
  const requests: WorkerRequest[] = [];
  let release: (value: WorkerResult) => void = () => undefined;
  const adapter: WorkerAdapter = {
    async probe(profile) { return { tool: 'codex', command: profile.command, available: true, detail: 'fixture', models: [], reviewSupported: true }; },
    async start(request, emit) {
      requests.push(request); if (!options.noSession) { emit({ kind: 'session', text: `session-${requests.length}`, time: Date.now() }); }
      if (request.run.role === 'cageEditor') {
        return { pid: process.pid, done: Promise.resolve({ state: 'succeeded' as const, text: '這次想請你幫忙看一下方案草稿，有哪些錯誤情況要補上，也麻煩指出來。', reason: '' }), async cancel() { return true; } };
      }
      const done = new Promise<WorkerResult>(resolve => {
        release = resolve;
        if (!options.hold) {
          const result = options.results?.shift() ?? { state: 'succeeded', text: request.run.role === 'executor' ? 'implemented' : '{"findings":[]}', reason: '' };
          if (request.run.role === 'executor') { void writeFile(join(root, 'work.txt'), `implemented-${requests.length}`).then(() => resolve(result)); }
          else { resolve(result); }
        }
      });
      return { pid: process.pid, done, async cancel() { release({ state: 'cancelled', text: '', reason: 'fixture stopped' }); return true; } };
    },
  };
  const runner = new AgentRunner(store, { codex: adapter, claude: adapter, grok: adapter, antigravity: adapter, "claude-cage": adapter }); await runner.initialize();
  const input = { root, goal: 'Implement C1', scope: ['work.txt'], criteria: [{ id: 'C1', description: 'Requested behavior works' }], ...(options.planReview === undefined ? {} : { planReview: options.planReview }) };
  return { root, store, config, runner, requests, input, release: (value: WorkerResult) => release(value) };
}
async function finished(runner: AgentRunner, taskId: string, runId: string) {
  for (let n = 0; n < 30; n++) { const page = await runner.getRun(taskId, runId, 0, 1000); if (!['queued', 'running'].includes(page.run.state)) { return page.run; } }
  throw new Error('fixture did not finish');
}
function reviewInput(taskId: string, stepKey = 'plan') { return { taskId, stepKey, role: 'planReviewer' as const, prompt: 'Draft: implement the C1 behavior within work.txt, reuse existing helpers, then verify.', expectedRevision: 1 }; }
function executionInput(taskId: string, stepKey = 'execute') { return { taskId, stepKey, role: 'executor' as const, prompt: 'Implement the final plan.', expectedRevision: 1 }; }
afterEach(async () => { vi.restoreAllMocks(); for (const root of roots.splice(0)) { await rm(root, { recursive: true, force: true }); } });

describe('parent-finalized plan review', () => {
  it('resumes the original review at medium without undoing the new high setting', async () => {
    const original = { ...binding, effort: 'medium', instructions: 'Check the original scope.' };
    const { runner, input, store, root, config, requests } = await setup({
      planReview: true, planReviewer: original, noSession: true,
      results: [{ state: 'failed', text: '', reason: 'connection interrupted' }],
    });
    const task = await runner.createTask(input);
    const first = await runner.runRole(reviewInput(task.id));
    await finished(runner, task.id, first.id);
    const changed = { ...original, effort: 'high', model: 'next-model', instructions: 'New instruction.' };
    const saved = await store.saveProjectConfig(root, { ...config.settings, planReviewer: changed }, config.revision);
    const retry = { ...reviewInput(task.id, 'retry'), resumeRunId: first.id, expectedRevision: saved.revision };
    await expect(runner.runRole({ ...retry, expectedRevision: 1 })).rejects.toThrow('配置已变化');
    await expect(runner.runRole({ ...retry, prompt: 'different draft' })).rejects.toThrow('相同');
    const second = await runner.runRole(retry);
    expect((await finished(runner, task.id, second.id)).state).toBe('succeeded');
    expect(requests[1].run).toMatchObject({ binding: original, prompt: requests[0].run.prompt, configRevision: saved.revision });
    await runner.cancelTask(task.id);
    const next = await runner.createTask(input);
    const fresh = await runner.runRole({ ...reviewInput(next.id), expectedRevision: saved.revision });
    await finished(runner, next.id, fresh.id);
    expect(fresh.binding).toEqual(changed);
  });
  it('keeps current tool permissions when restarting an interrupted review', async () => {
    const { runner, input, store, root, config, requests } = await setup({
      planReview: true, planReviewer: binding, results: [{ state: 'failed', text: '', reason: 'offline' }],
    });
    const task = await runner.createTask(input);
    const first = await runner.runRole(reviewInput(task.id));
    await finished(runner, task.id, first.id);
    const retry = { ...reviewInput(task.id, 'retry'), resumeRunId: first.id };
    const removed = await store.saveProjectConfig(root, { ...config.settings, planReviewer: null, planReviewer2: binding }, config.revision);
    await expect(runner.runRole({ ...retry, expectedRevision: removed.revision })).rejects.toThrow('尚未配置');
    const switched = await store.saveProjectConfig(root, { ...config.settings, planReviewer: { ...binding, tool: 'grok' } }, removed.revision);
    await expect(runner.runRole({ ...retry, expectedRevision: switched.revision })).rejects.toThrow('跨工具');
    const noPath = await store.saveProjectConfig(root, { ...config.settings, tools: { ...config.settings.tools, codex: null } }, switched.revision);
    await expect(runner.runRole({ ...retry, expectedRevision: noPath.revision })).rejects.toThrow('路径');
    expect(requests).toHaveLength(1);
  });
  it('revalidates and polishes the original Cage brief without resuming the editor or Cage session', async () => {
    const cage = { ...binding, tool: 'claude-cage' as const, model: 'opus', effort: 'medium' };
    const { runner, input, store, root, config, requests } = await setup({
      planReview: true, planReviewer: cage, results: [{ state: 'failed', text: '', reason: 'offline' }],
    });
    const task = await runner.createTask(input);
    const step = { ...reviewInput(task.id), cageBrief: '這次想請你幫忙確認草稿有沒有涵蓋錯誤情況。' };
    const first = await runner.runRole(step);
    await finished(runner, task.id, first.id);
    const saved = await store.saveProjectConfig(root, { ...config.settings, planReviewer: { ...cage, effort: 'high' }, cageEditor: { ...binding, effort: 'high' } }, config.revision);
    const retry = { ...step, stepKey: 'retry', resumeRunId: first.id, expectedRevision: saved.revision };
    await expect(runner.runRole({ ...retry, cageBrief: '請改看另一份草稿。' })).rejects.toThrow('相同');
    const second = await runner.runRole(retry);
    expect((await finished(runner, task.id, second.id)).state).toBe('succeeded');
    expect(requests.map(r => r.run.role)).toEqual(['cageEditor', 'planReviewer', 'cageEditor', 'planReviewer']);
    expect(requests[2].run.binding).toEqual(requests[0].run.binding);
    expect(requests[3].run.binding).toEqual(cage);
    expect(requests[3].run.prompt).not.toContain(step.prompt);
    expect(requests.every(r => r.resumeSession === null)).toBe(true);
  });
  it('requires both independent planning reviews and considers the first reviewer’s blockers at finalization', async () => {
    const { runner, input, requests, store } = await setup({
      planReview: true, planReviewer: binding,
      planReviewer2: { ...binding, tool: 'claude-cage' },
      results: [{ state: 'succeeded', text: JSON.stringify({ findings: [blocking] }), reason: '' }],
    });
    const task = await runner.createTask(input);
    const cage = { ...reviewInput(task.id, 'cage-plan'), role: 'planReviewer2' as const, cageBrief: '這次想請你幫忙確認草稿有沒有涵蓋錯誤情況。' };
    expect(task.planReviewRoles).toEqual(['planReviewer', 'planReviewer2']);
    await expect(runner.runRole(cage)).rejects.toThrow(/第一位/);
    const first = await runner.runRole(reviewInput(task.id)); await finished(runner, task.id, first.id);
    await expect(runner.finalizePlan({ taskId: task.id, reviewRunId: first.id, finalPlan, decisionNotes })).rejects.toThrow(/所有规划/);
    await expect(runner.runRole(reviewInput(task.id, 'repeat-first'))).rejects.toThrow(/每位/);
    const second = await runner.runRole(cage); expect(second.binding.tool).toBe('claude-cage');
    expect((await finished(runner, task.id, second.id)).state).toBe('succeeded');
    const cageRequest = requests.find(request => request.run.binding.tool === 'claude-cage')!;
    expect(requests[1].run.role).toBe('cageEditor');
    expect(cageRequest.run.prompt).toContain('方案草稿');
    expect(cageRequest.run.prompt).not.toContain(cage.prompt);
    await expect(runner.finalizePlan({ taskId: task.id, reviewRunId: second.id, finalPlan, decisionNotes: 'All concerns were reviewed without identifying the affected requirement.' })).rejects.toThrow(/阻塞意见/);
    await runner.finalizePlan({ taskId: task.id, reviewRunId: second.id, finalPlan, decisionNotes });
    expect((await store.task(task.id)).planApproval?.reviewRunId).toBe(second.id);
    const execute = await runner.runRole(executionInput(task.id)); await finished(runner, task.id, execute.id);
  });

  it('restarts the exact read-only draft when auth switching stopped startup before any session ID arrived', async () => {
    const { runner, input, release, requests } = await setup({ planReview: true, hold: true, noSession: true }); const task = await runner.createTask(input);
    const original = await runner.runRole(reviewInput(task.id)); await runner.getRun(task.id, original.id);
    const barrier = await runner.prepareCodexAuthSwitch(process.env.CODEX_HOME ?? join(homedir(), '.codex')); runner.finishCodexAuthSwitch(barrier);
    expect((await runner.getRun(task.id, original.id)).run.sessionId).toBeNull();
    try {
      await expect(runner.runRole({ ...reviewInput(task.id, 'changed-draft'), resumeRunId: original.id, prompt: 'An unrelated replacement design' })).rejects.toThrow(/草案|续接/);
      expect(requests).toHaveLength(1);
      const resumed = await runner.runRole({ ...reviewInput(task.id, 'restart-original-draft'), resumeRunId: original.id }); await runner.getRun(task.id, resumed.id);
      expect(requests[1].resumeSession).toBeNull(); expect(requests[1].run.prompt).toBe(requests[0].run.prompt);
      release({ state: 'succeeded', text: '{"findings":[]}', reason: '' }); await finished(runner, task.id, resumed.id);
    } finally { await runner.cancelTask(task.id); }
  });
  it('rejects an unexecutable oversized final plan before making the decision immutable', async () => {
    const { runner, store, input } = await setup({ planReview: true });
    const task = await runner.createTask({ ...input, goal: 'g'.repeat(12000) });
    const review = await runner.runRole(reviewInput(task.id)); await finished(runner, task.id, review.id);
    await expect(runner.finalizePlan({ taskId: task.id, reviewRunId: review.id, finalPlan: 'p'.repeat(48000), decisionNotes: 'n'.repeat(8000) })).rejects.toThrow(/过长|长度/);
    expect((await store.task(task.id)).planApproval).toBeUndefined();
    await runner.finalizePlan({ taskId: task.id, reviewRunId: review.id, finalPlan, decisionNotes });
    const execute = await runner.runRole(executionInput(task.id)); await finished(runner, task.id, execute.id);
  });
  it('rejects an oversized execution handoff clearly without submitting a worker or losing the finalized plan', async () => {
    const { runner, store, requests, input } = await setup({ planReview: true }); const task = await runner.createTask(input);
    const review = await runner.runRole(reviewInput(task.id)); await finished(runner, task.id, review.id);
    await runner.finalizePlan({ taskId: task.id, reviewRunId: review.id, finalPlan: 'p'.repeat(48000), decisionNotes });
    await expect(runner.runRole({ ...executionInput(task.id), prompt: 'h'.repeat(20000) })).rejects.toThrow(/交接|提示.*过长/);
    expect(requests.filter(request => request.run.role === 'executor')).toHaveLength(0);
    expect((await store.task(task.id)).planApproval?.reviewRunId).toBe(review.id);
    const execute = await runner.runRole(executionInput(task.id)); await finished(runner, task.id, execute.id);
  });
  it('requires the exact paused planning session rather than substituting a fresh draft after an auth switch', async () => {
    const { runner, input, release } = await setup({ planReview: true, hold: true }); const task = await runner.createTask(input);
    const first = await runner.runRole(reviewInput(task.id)); await runner.getRun(task.id, first.id);
    release({ state: 'succeeded', text: '{"findings":[]}', reason: '' }); await finished(runner, task.id, first.id);
    const paused = await runner.runRole(reviewInput(task.id, 'plan-2')); await runner.getRun(task.id, paused.id);
    const barrier = await runner.prepareCodexAuthSwitch(process.env.CODEX_HOME ?? join(homedir(), '.codex')); runner.finishCodexAuthSwitch(barrier);
    await expect(runner.runRole(reviewInput(task.id, 'replacement'))).rejects.toThrow(/续接|原.*运行/);
    const resumed = await runner.runRole({ ...reviewInput(task.id, 'resume-2'), resumeRunId: paused.id }); await runner.getRun(task.id, resumed.id);
    release({ state: 'succeeded', text: '{"findings":[]}', reason: '' }); await finished(runner, task.id, resumed.id);
    await expect(runner.runRole(reviewInput(task.id, 'plan-3'))).rejects.toThrow(/两|2|上限/);
  });
  it.each([undefined, false])('preserves the direct executor flow for planReview=%s', async planReview => {
    const { runner, input } = await setup({ planReview, reviewer: null }); const task = await runner.createTask(input);
    const run = await runner.runRole(executionInput(task.id)); expect((await finished(runner, task.id, run.id)).state).toBe('succeeded');
    await expect(runner.runRole(reviewInput(task.id))).rejects.toThrow(/规划|开启/);
  });
  it('requires a configured independent role before creating a peer-reviewed task', async () => {
    const { runner, input } = await setup({ planReview: true, reviewer: null, planReviewer: null });
    await expect(runner.createTask(input)).rejects.toThrow(/规划|审查/);
  });
  it.each([undefined, null])('reuses the code reviewer when planReviewer=%s without requiring an executor artifact', async planReviewer => {
    const { runner, input, requests } = await setup({ planReview: true, ...(planReviewer === undefined ? {} : { planReviewer }) }); const task = await runner.createTask(input);
    await expect(runner.runRole(executionInput(task.id))).rejects.toThrow(/规划|定稿/);
    const run = await runner.runRole(reviewInput(task.id)); expect(run.binding.tool).toBe('codex'); expect(run.afterRunId).toBeNull();
    expect((await finished(runner, task.id, run.id)).state).toBe('succeeded');
    expect(requests[0].run.prompt).toContain('Draft:'); expect(requests[0].run.prompt).toContain('Do not write files');
    await expect(runner.runRole(executionInput(task.id))).rejects.toThrow(/定稿/);
  });
  it('persists the parent decision and sends the final plan to the executor', async () => {
    const { runner, store, input } = await setup({ planReview: true, planReviewer: { ...binding, tool: 'claude' } }); const task = await runner.createTask(input);
    const review = await runner.runRole(reviewInput(task.id)); await finished(runner, task.id, review.id); expect(review.binding.tool).toBe('claude');
    const approval = { taskId: task.id, reviewRunId: review.id, finalPlan, decisionNotes };
    const finalized = await runner.finalizePlan(approval); expect(finalized.planApproval).toMatchObject({ reviewRunId: review.id, finalPlan, decisionNotes });
    expect((await store.task(task.id)).planApproval).toEqual(finalized.planApproval);
    expect((await runner.finalizePlan(approval)).planApproval).toEqual(finalized.planApproval);
    await expect(runner.finalizePlan({ ...approval, finalPlan: 'Conflicting final plan' })).rejects.toThrow(/冲突|定稿/);
    const execute = await runner.runRole(executionInput(task.id)); expect(execute.prompt).toContain(finalPlan); await finished(runner, task.id, execute.id);
    await expect(runner.runRole(reviewInput(task.id, 'late-plan'))).rejects.toThrow(/执行|冻结/);
    await expect(runner.finalizePlan({ ...approval, decisionNotes: 'Rewrite history after execution' })).rejects.toThrow(/执行|冻结|冲突/);
    expect((await runner.finalizePlan(approval)).planApproval).toEqual(finalized.planApproval);
  });
  it('requires specific decisions for blocking findings', async () => {
    const { runner, input } = await setup({ planReview: true, results: [{ state: 'succeeded', text: JSON.stringify({ findings: [blocking] }), reason: '' }] }); const task = await runner.createTask(input);
    const review = await runner.runRole(reviewInput(task.id)); await finished(runner, task.id, review.id);
    for (const notes of ['', 'ok', 'Looks good, proceed with the proposed plan.']) {
      await expect(runner.finalizePlan({ taskId: task.id, reviewRunId: review.id, finalPlan, decisionNotes: notes })).rejects.toThrow();
    }
    const notes = 'C1: accepted the failure-handling finding; add validation and a failing-input regression before running acceptance.';
    expect((await runner.finalizePlan({ taskId: task.id, reviewRunId: review.id, finalPlan, decisionNotes: notes })).planApproval?.decisionNotes).toBe(notes);
  });
  it('returns an identical persisted approval during execution without writing or changing the decision', async () => {
    const { runner, input, release, store } = await setup({ planReview: true, hold: true }); const task = await runner.createTask(input);
    const review = await runner.runRole(reviewInput(task.id)); await runner.getRun(task.id, review.id);
    release({ state: 'succeeded', text: '{"findings":[]}', reason: '' }); await finished(runner, task.id, review.id);
    const approval = { taskId: task.id, reviewRunId: review.id, finalPlan, decisionNotes };
    const finalized = await runner.finalizePlan(approval);
    const execute = await runner.runRole(executionInput(task.id)); await runner.getRun(task.id, execute.id);
    const save = vi.spyOn(store, 'saveTask');
    try {
      expect((await runner.finalizePlan(approval)).planApproval).toEqual(finalized.planApproval);
      expect(save).not.toHaveBeenCalled();
      await expect(runner.finalizePlan({ ...approval, finalPlan: 'Changed final plan during execution' })).rejects.toThrow();
    } finally { await runner.cancelTask(task.id); }
    await expect(runner.finalizePlan(approval)).rejects.toThrow(/结束/);
  });
  it.each(['failed', 'cancelled', 'unknown', 'malformed'] as const)('invalidates an earlier approval when a second review is %s and never uses stale success', async state => {
    const { runner, input, store } = await setup({ planReview: true, results: [{ state: 'succeeded', text: '{"findings":[]}', reason: '' }, { state: state === 'malformed' ? 'succeeded' : state, text: 'invalid review output', reason: 'review failed' }] }); const task = await runner.createTask(input);
    const first = await runner.runRole(reviewInput(task.id)); await finished(runner, task.id, first.id);
    await runner.finalizePlan({ taskId: task.id, reviewRunId: first.id, finalPlan, decisionNotes });
    const second = await runner.runRole(reviewInput(task.id, 'plan-2')); await finished(runner, task.id, second.id);
    expect((await store.task(task.id)).planApproval).toBeUndefined();
    await expect(runner.finalizePlan({ taskId: task.id, reviewRunId: first.id, finalPlan, decisionNotes })).rejects.toThrow(/最新|过期|未知/);
    await expect(runner.finalizePlan({ taskId: task.id, reviewRunId: second.id, finalPlan, decisionNotes })).rejects.toThrow(/完成|成功|未知/);
    await expect(runner.runRole(executionInput(task.id))).rejects.toThrow(/规划|定稿|未知/);
  });
  it('retries an interrupted reviewer on the same draft without charging a round', async () => {
    const { runner, input } = await setup({ planReview: true, noSession: true, results: [{ state: 'needs_input', text: '', reason: 'permission denied' }] });
    const task = await runner.createTask(input);
    const first = await runner.runRole(reviewInput(task.id));
    expect((await finished(runner, task.id, first.id)).state).toBe('needs_input');
    const retry = { ...reviewInput(task.id, 'retry'), resumeRunId: first.id };
    await expect(runner.runRole({ ...retry, prompt: 'another draft' })).rejects.toThrow(/相同/);
    const second = await runner.runRole(retry);
    expect((await finished(runner, task.id, second.id)).state).toBe('succeeded');
    expect((await runner.runRole(retry)).id).toBe(second.id);
    const final = await runner.runRole(reviewInput(task.id, 'final-review'));
    expect((await finished(runner, task.id, final.id)).state).toBe('succeeded');
    await expect(runner.runRole(reviewInput(task.id, 'extra-review'))).rejects.toThrow(/上限/);
  });
  it('limits planning to two rounds independently of zero execution reworks and keeps step keys idempotent', async () => {
    const { runner, input } = await setup({ planReview: true, reworks: 0 }); const task = await runner.createTask(input);
    const firstInput = reviewInput(task.id); const first = await runner.runRole(firstInput); await finished(runner, task.id, first.id);
    expect((await runner.runRole(firstInput)).id).toBe(first.id);
    await expect(runner.runRole({ ...firstInput, prompt: 'different draft' })).rejects.toThrow(/冲突/);
    const second = await runner.runRole(reviewInput(task.id, 'plan-2')); await finished(runner, task.id, second.id);
    await expect(runner.runRole(reviewInput(task.id, 'plan-3'))).rejects.toThrow(/两|2|上限/);
    await runner.finalizePlan({ taskId: task.id, reviewRunId: second.id, finalPlan, decisionNotes });
    const execute = await runner.runRole(executionInput(task.id)); await finished(runner, task.id, execute.id);
    await expect(runner.runRole(executionInput(task.id, 'rework'))).rejects.toThrow(/返工|上限/);
  });
  it.each(['failed', 'unknown', 'malformed', 'foreign', 'missing', 'executor'] as const)('rejects %s review evidence for approval', async kind => {
    const result: WorkerResult = { state: kind === 'failed' ? 'failed' : kind === 'unknown' ? 'unknown' : 'succeeded', text: kind === 'malformed' ? 'not json' : '{"findings":[]}', reason: 'fixture result' };
    const { runner, input, store } = await setup({ planReview: true, results: [result] }); const task = await runner.createTask(input);
    const review = await runner.runRole(reviewInput(task.id)); await finished(runner, task.id, review.id);
    let reviewRunId = review.id;
    if (kind === 'missing') { reviewRunId = randomUUID(); }
    if (kind === 'foreign') { const other = await setup({ planReview: true }); const foreignTask = await other.runner.createTask(other.input); const foreign = await other.runner.runRole(reviewInput(foreignTask.id)); await finished(other.runner, foreignTask.id, foreign.id); reviewRunId = foreign.id; }
    if (kind === 'executor') { const persisted = await store.task(task.id); persisted.runs[0].role = 'executor'; await store.saveTask(persisted); const restored = new AgentRunner(store, {} as Record<'codex' | 'claude' | 'grok', WorkerAdapter>); await restored.initialize(); await expect(restored.finalizePlan({ taskId: task.id, reviewRunId, finalPlan, decisionNotes })).rejects.toThrow(); return; }
    await expect(runner.finalizePlan({ taskId: task.id, reviewRunId, finalPlan, decisionNotes })).rejects.toThrow();
  });
  it('blocks concurrent execution and finalization while a planning worker is still running', async () => {
    const { runner, input } = await setup({ planReview: true, hold: true }); const task = await runner.createTask(input);
    const review = await runner.runRole(reviewInput(task.id)); await runner.getRun(task.id, review.id);
    try {
      await expect(runner.finalizePlan({ taskId: task.id, reviewRunId: review.id, finalPlan, decisionNotes })).rejects.toThrow(/进行|结束|完成/);
      await expect(runner.runRole(executionInput(task.id))).rejects.toThrow(/进行/);
    } finally { await runner.cancelTask(task.id); }
  });
  it('preserves unknown state and ended-task safeguards for finalization', async () => {
    const { runner, input } = await setup({ planReview: true }); const task = await runner.createTask(input);
    const review = await runner.runRole(reviewInput(task.id)); await finished(runner, task.id, review.id); await runner.cancelTask(task.id);
    await expect(runner.finalizePlan({ taskId: task.id, reviewRunId: review.id, finalPlan, decisionNotes })).rejects.toThrow(/结束/);
  });
  it('rejects malformed parent approvals without granting execution permission', async () => {
    const { runner, input } = await setup({ planReview: true }); const task = await runner.createTask(input);
    const review = await runner.runRole(reviewInput(task.id)); await finished(runner, task.id, review.id);
    const approval = { taskId: task.id, reviewRunId: review.id, finalPlan, decisionNotes };
    for (const value of [{ ...approval, finalPlan: ' ' }, { ...approval, reviewRunId: 'not-a-uuid' }, { ...approval, unrecognized: true }]) { await expect(runner.finalizePlan(value)).rejects.toThrow(); }
    await expect(runner.runRole(executionInput(task.id))).rejects.toThrow(/定稿/);
  });
  it('freezes an approved plan even when the first executor fails', async () => {
    const { runner, input } = await setup({ planReview: true, results: [{ state: 'succeeded', text: '{"findings":[]}', reason: '' }, { state: 'failed', text: '', reason: 'executor failed' }] }); const task = await runner.createTask(input);
    const review = await runner.runRole(reviewInput(task.id)); await finished(runner, task.id, review.id);
    await runner.finalizePlan({ taskId: task.id, reviewRunId: review.id, finalPlan, decisionNotes });
    const execute = await runner.runRole(executionInput(task.id)); expect((await finished(runner, task.id, execute.id)).state).toBe('failed');
    await expect(runner.runRole(reviewInput(task.id, 'late-plan'))).rejects.toThrow(/执行|冻结/);
  });
  it('never returns an approval retry while execution has an unknown result', async () => {
    const { runner, input } = await setup({ planReview: true, results: [{ state: 'succeeded', text: '{"findings":[]}', reason: '' }, { state: 'unknown', text: '', reason: 'executor uncertain' }] }); const task = await runner.createTask(input);
    const review = await runner.runRole(reviewInput(task.id)); await finished(runner, task.id, review.id);
    const approval = { taskId: task.id, reviewRunId: review.id, finalPlan, decisionNotes }; await runner.finalizePlan(approval);
    const execute = await runner.runRole(executionInput(task.id)); await finished(runner, task.id, execute.id);
    await expect(runner.finalizePlan(approval)).rejects.toThrow(/未知/);
  });
  it('does not count an auth-paused planning session as a completed review round', async () => {
    const { runner, input, release } = await setup({ planReview: true, hold: true }); const task = await runner.createTask(input);
    const original = await runner.runRole(reviewInput(task.id)); await runner.getRun(task.id, original.id);
    const barrier = await runner.prepareCodexAuthSwitch(process.env.CODEX_HOME ?? join(homedir(), '.codex')); runner.finishCodexAuthSwitch(barrier);
    const resumed = await runner.runRole({ ...reviewInput(task.id, 'plan-resumed'), resumeRunId: original.id }); await runner.getRun(task.id, resumed.id);
    release({ state: 'succeeded', text: '{"findings":[]}', reason: '' }); await finished(runner, task.id, resumed.id);
    const second = await runner.runRole(reviewInput(task.id, 'plan-2')); await runner.getRun(task.id, second.id);
    release({ state: 'succeeded', text: '{"findings":[]}', reason: '' }); await finished(runner, task.id, second.id);
    await expect(runner.runRole(reviewInput(task.id, 'plan-3'))).rejects.toThrow(/两|2|上限/);
  });
  it('resumes an auth-paused second round with exact identity and never enables a third ordinary round', async () => {
    const { runner, input, release } = await setup({ planReview: true, hold: true }); const task = await runner.createTask(input);
    const first = await runner.runRole(reviewInput(task.id)); await runner.getRun(task.id, first.id);
    release({ state: 'succeeded', text: '{"findings":[]}', reason: '' }); await finished(runner, task.id, first.id);
    const second = await runner.runRole(reviewInput(task.id, 'plan-2')); await runner.getRun(task.id, second.id);
    const barrier = await runner.prepareCodexAuthSwitch(process.env.CODEX_HOME ?? join(homedir(), '.codex')); runner.finishCodexAuthSwitch(barrier);
    await expect(runner.runRole({ ...reviewInput(task.id, 'bad-resume'), resumeRunId: randomUUID() })).rejects.toThrow(/续接|会话/);
    const resumed = await runner.runRole({ ...reviewInput(task.id, 'plan-2-resumed'), resumeRunId: second.id }); await runner.getRun(task.id, resumed.id);
    release({ state: 'succeeded', text: '{"findings":[]}', reason: '' }); await finished(runner, task.id, resumed.id);
    await expect(runner.runRole(reviewInput(task.id, 'plan-3'))).rejects.toThrow(/两|2|上限/);
    await runner.finalizePlan({ taskId: task.id, reviewRunId: resumed.id, finalPlan, decisionNotes });
  });
  it('serializes a new review against finalization so stale approval cannot survive', async () => {
    const { runner, input, store } = await setup({ planReview: true }); const task = await runner.createTask(input);
    const first = await runner.runRole(reviewInput(task.id)); await finished(runner, task.id, first.id);
    let entered!: () => void; let unblock!: () => void;
    const writing = new Promise<void>(resolve => { entered = resolve; }); const gate = new Promise<void>(resolve => { unblock = resolve; });
    const save = store.saveTask.bind(store); vi.spyOn(store, 'saveTask').mockImplementationOnce(async value => { entered(); await gate; await save(value); });
    const finalizing = runner.finalizePlan({ taskId: task.id, reviewRunId: first.id, finalPlan, decisionNotes }); await writing;
    const reviewing = runner.runRole(reviewInput(task.id, 'plan-2')); unblock(); await finalizing; const second = await reviewing; await finished(runner, task.id, second.id);
    expect((await store.task(task.id)).planApproval).toBeUndefined(); await expect(runner.runRole(executionInput(task.id))).rejects.toThrow(/定稿/);
  });
  it('does not expose an unpersisted approval if saving the decision fails', async () => {
    const { runner, input, store } = await setup({ planReview: true }); const task = await runner.createTask(input);
    const review = await runner.runRole(reviewInput(task.id)); await finished(runner, task.id, review.id);
    vi.spyOn(store, 'saveTask').mockRejectedValueOnce(new Error('disk unavailable'));
    await expect(runner.finalizePlan({ taskId: task.id, reviewRunId: review.id, finalPlan, decisionNotes })).rejects.toThrow('disk unavailable');
    await expect(runner.runRole(executionInput(task.id))).rejects.toThrow(/定稿/);
  });
});
