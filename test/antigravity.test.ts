import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { editableConfigSchema, emptySettings, type WorkerEvent, type WorkerRequest } from '../src/agents/contracts';
import { discoverPaths } from '../src/agents/paths';
import { teamMarkup } from '../src/agents/panel';
import type { Launcher } from '../src/agents/adapters/process';
import { workerRequest } from './agentFixtures';
import { startAgentHost } from '../src/agents/host';
import { AgentClient } from '../src/agents/client';
import { AgentStore } from '../src/agents/store';
import { AgentRunner } from '../src/agents/runner';

vi.mock('node:os', async original => {
  const actual = await original<typeof import('node:os')>();
  return { ...actual, homedir: () => process.env['ANTIGRAVITY_TEST_HOME'] ?? actual.homedir() };
});

const roots: string[] = [];
afterEach(async () => { vi.unstubAllEnvs(); for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

async function request(prompt = 'HELLO', role: 'executor' | 'reviewer' = 'executor'): Promise<WorkerRequest> {
  const root = await mkdtemp(join(tmpdir(), 'helper-antigravity-')); roots.push(root);
  const value = workerRequest(root, 'grok', role, prompt); value.run.binding.tool = 'antigravity'; return value;
}
const launcher: Launcher = (_command, args, options) => spawn(process.execPath, [resolve('test/fixtures/agents/antigravity.cjs'), ...args], { ...options, stdio: 'pipe' });
async function adapter(milliseconds = 15000) {
  const { AntigravityAdapter } = await import('../src/agents/adapters/antigravity');
  return new AntigravityAdapter(launcher, milliseconds);
}

describe('Antigravity integration', () => {
  it.each(['--mode-only', '--empty-after-mode', '--model-eof'])('refreshes the model list before submitting a script once (%s)', async fault => {
    const { AntigravityAdapter } = await import('../src/agents/adapters/antigravity');
    const value = await request('EXECUTE_PROBE');
    value.run.role = 'scriptExecutor'; value.run.scriptCommand = 'npm test';
    value.run.binding.model = 'gemini-b'; value.run.binding.effort = 'xhigh';
    if (fault === '--empty-after-mode') value.resumeSession = 'only-this-session';
    const events: WorkerEvent[] = [];
    const phases: string[] = [];
    value.onPhase = phase => phases.push(phase);
    let attempts = 0;
    const worker = new AntigravityAdapter((command, args, options) =>
      launcher(command, [...args, '--trace', ...(attempts++ === 0 ? [fault] : [])], options));
    const handle = await worker.start(value, event => events.push(event));
    expect((await handle.done).state).toBe('succeeded');
    expect(attempts).toBe(2);
    expect(events.filter(e => e.kind === 'session')).toHaveLength(1);
    expect(events.filter(e => e.kind === 'error')).toHaveLength(1);
    expect(phases).toEqual(['preparing', 'submitting']);
    const root = value.task.project.root;
    const calls = await readFile(join(root, 'methods.txt'), 'utf8');
    expect(calls.match(/session\/prompt/g)).toHaveLength(1);
    expect(calls.match(value.resumeSession ? /session\/load/g : /session\/new/g)).toHaveLength(2);
    expect(JSON.parse(await readFile(join(root, 'acp-report.json'), 'utf8'))).toMatchObject({loaded:value.resumeSession,config:{model:'gemini-b',thought_level:'xhigh'}});
  });
  it('keeps a failed model lookup in one run and preserves the initial execution on recovery', async () => {
    const { AntigravityAdapter } = await import('../src/agents/adapters/antigravity');
    const root = (await request()).task.project.root;
    let offline = true;
    const worker = new AntigravityAdapter((command, args, options) =>
      launcher(command, [...args, '--trace', ...(offline ? ['--mode-only'] : [])], options));
    const store = new AgentStore(join(root,'team-data'));
    const settings = emptySettings();
    settings.enabled = true; settings.limits.reworks = 0; settings.tools.antigravity = process.execPath;
    settings.executor = {tool:'antigravity',model:'gemini-a',effort:'low',instructions:''};
    await store.saveProjectConfig(root,settings,0);
    const runner = new AgentRunner(store,{antigravity:worker,codex:worker,claude:worker,grok:worker,'claude-cage':worker});
    await runner.initialize();
    const task = await runner.createTask({root,goal:'test',scope:['work.txt'],criteria:[{id:'C1',description:'done'}]});
    const step = {taskId:task.id,stepKey:'start',role:'executor' as const,prompt:'HELLO',expectedRevision:1};
    const finish = async (stepKey: string) => {
      const run = await runner.runRole({...step,stepKey});
      let page = await runner.getRun(task.id,run.id);
      while (['queued','running'].includes(page.run.state)) page = await runner.getRun(task.id,run.id,page.cursor,500);
      return page.run;
    };
    const failed = await finish(step.stepKey);
    expect(failed).toMatchObject({state:'failed',executionNotStarted:true,sessionId:null});
    expect(failed.reason).toMatch(/模型列表.*未发送/);
    expect(failed.reason).not.toContain('不支持');
    expect((await runner.runRole(step)).id).toBe(failed.id);
    expect((await store.task(task.id)).runs).toHaveLength(1);
    const calls = await readFile(join(root,'methods.txt'),'utf8');
    expect(calls.match(/session\/new/g)).toHaveLength(3);
    expect(calls).not.toContain('session/prompt');
    offline = false;
    expect((await finish('after-recovery')).state).toBe('succeeded');
    await expect(runner.runRole({...step,stepKey:'extra'})).rejects.toThrow('返工上限');
  }, 30000);
  it('retries an empty model list in the settings panel without prompting', async () => {
    const { AntigravityAdapter } = await import('../src/agents/adapters/antigravity');
    const value = await request();
    let attempts = 0;
    const worker = new AntigravityAdapter((command,args,options) =>
      launcher(command,[...args,...(attempts++ === 0 ? ['--mode-only'] : [])],options));
    expect((await worker.probe(value.profile)).models).toHaveLength(2);
    expect(attempts).toBe(2);
  });
  it.each(['unavailable', 'auth', 'cancel', 'permission', 'switched', 'post-submit'] as const)('never retries %s as a missing model list', async mode => {
    const { AntigravityAdapter } = await import('../src/agents/adapters/antigravity');
    const value = await request(mode === 'post-submit' ? 'CLOSE_EARLY' : 'HELLO');
    const root = value.task.project.root;
    value.run.binding.model = mode === 'unavailable' ? 'not-listed' : 'gemini-a';
    if (mode === 'switched') value.run.binding.effort = 'high';
    let attempts = 0, stopped = false;
    value.isStopped = () => stopped;
    const flags = {
      auth:['--auth-error'], permission:['--mode-only','--early-tool'], cancel:['--mode-only'],
      switched:['--switch-after-effort'], unavailable:[], 'post-submit':[],
    }[mode];
    const worker = new AntigravityAdapter((command,args,options) => {
      attempts++; return launcher(command,[...args,'--trace',...flags],options);
    });
    const started = worker.start(value, e => { if (mode === 'cancel' && e.kind === 'error') stopped = true; });
    if (mode === 'post-submit') expect((await (await started).done).state).toBe('unknown');
    else {
      const expected = { unavailable:/所选模型/, auth:/Authentication/, cancel:/停止|取消/, permission:/工具|权限/, switched:/未保持所选模型/ };
      await expect(started).rejects.toThrow(expected[mode]);
      expect(await readFile(join(root,'methods.txt'),'utf8')).not.toContain('session/prompt');
    }
    expect(attempts).toBe(1);
  });

  it.each(['STARTED', 'TOOL', 'USED', 'NO_USAGE', 'PARTIAL', 'NO_AUTH', 'LATE', 'RESUME'])(
    'does not retry an eligibility error with %s', async mode => {
      const value = await request('CHECK_NETWORK ' + mode, 'reviewer');
      if (mode === 'RESUME') value.resumeSession = 'specific-session';
      const handle = await (await adapter()).start(value, () => {});
      const result = await handle.done;
      expect(result.state).toBe(mode === 'LATE' ? 'unknown' : 'needs_input');
      expect(result.retryablePreflight).toBeUndefined();
    });

  it.each(['recovered', 'offline', 'cancelled'])('keeps one review run across a Google eligibility disconnect (%s)', async mode => {
    const { AntigravityAdapter } = await import('../src/agents/adapters/antigravity');
    const root = (await request()).task.project.root;
    const pids: number[] = [];
    const efforts: string[] = [];
    let online = false;
    const worker = new AntigravityAdapter((command, args, options) => {
      const retry = online || (pids.length && mode === 'recovered');
      efforts.push(args[args.indexOf('--effort') + 1]);
      const child = launcher(command, retry ? [...args, '--reconnected'] : args, options);
      pids.push(child.pid!);
      return child;
    });
    const store = new AgentStore(join(root, 'team-data'));
    const settings = emptySettings();
    settings.enabled = true;
    settings.planReviewer = { tool: 'antigravity', model: 'gemini-4-neon', effort: 'medium', instructions: '' };
    settings.executor = settings.planReviewer;
    settings.tools.antigravity = process.execPath;
    const config = await store.saveProjectConfig(root, settings, 0);
    const runner = new AgentRunner(store, { antigravity: worker, codex: worker, claude: worker, grok: worker, 'claude-cage': worker });
    await runner.initialize();
    const task = await runner.createTask({ root, goal: 'review', scope: ['.'], criteria: [{ id: 'C1', description: 'review' }], planReview: true });
    const input = { taskId: task.id, stepKey: 'review', role: 'planReviewer' as const, expectedRevision: config.revision, prompt: 'CHECK_NETWORK' };
    const run = await runner.runRole(input);
    let page = await runner.getRun(task.id, run.id);
    const notices: string[] = [];
    while (['queued', 'running'].includes(page.run.state)) {
      page = await runner.getRun(task.id, run.id, page.cursor, 300);
      notices.push(...page.events.filter(event => event.kind === 'error').map(event => event.text));
      if (mode === 'cancelled' && notices.length) await runner.cancelTask(task.id);
    }
    expect(notices).toHaveLength(mode === 'offline' ? 2 : 1);
    expect(pids).toHaveLength(mode === 'offline' ? 3 : mode === 'recovered' ? 2 : 1);
    if (mode === 'recovered') {
      expect(page.run).toMatchObject({ state: 'succeeded', pid: pids.at(-1), sessionId: 'review-session' });
      expect((await runner.runRole(input)).id).toBe(run.id);
    } else if (mode === 'offline') {
      expect(page.run.state).toBe('failed');
      expect(page.run.reason).toMatch(/上限.*EOF/);
      // 网络恢复时项目已改为 high。原评审仍发 medium，不回写项目，也不重复派发。
      online = true;
      const saved = await store.saveProjectConfig(root, { ...settings, planReviewer: { ...settings.planReviewer, effort: 'high' } }, config.revision);
      const retry = { ...input, stepKey: 'resume', expectedRevision: saved.revision, resumeRunId: run.id };
      const resumed = await runner.runRole(retry);
      let result = await runner.getRun(task.id, resumed.id);
      while (['queued', 'running'].includes(result.run.state)) {
        result = await runner.getRun(task.id, resumed.id, result.cursor, 300);
      }
      expect(result.run.state).toBe('succeeded');
      expect((await runner.runRole(retry)).id).toBe(resumed.id);
      expect(efforts).toEqual(['medium', 'medium', 'medium', 'medium']);
      expect((await store.getProjectConfig(root))?.settings.planReviewer?.effort).toBe('high');
    } else {
      expect(page.run.state).toBe('cancelled');
    }
  });

  it('saves the new tool without invalidating existing three-tool configurations', () => {
    const old = { ...emptySettings(), tools: { codex: 'C:/codex.exe', claude: null, grok: 'C:/grok.exe' } };
    expect(editableConfigSchema.parse(old).tools).toMatchObject({ ...old.tools, antigravity: null });
    expect(editableConfigSchema.parse({ ...old, executor: { tool: 'antigravity', model: 'gemini-test', effort: 'high', instructions: '' } }).executor?.tool).toBe('antigravity');
  });
  it('offers Antigravity for every role and its native path', () => {
    expect(teamMarkup().match(/<option value="antigravity">/g)).toHaveLength(8);
    expect(teamMarkup()).toMatch(/id="team-scriptExecutor-tool"[^<]*>[\s\S]*?<option value="grok">Grok<\/option>/);
    expect(teamMarkup()).toContain('id="team-path-antigravity"');
  });
  it('accepts native Neon settings and resolves the old Cage alias before launching the CLI', async () => {
    const settings = emptySettings();
    const editor = { tool: 'antigravity', model: 'gemini-4-neon', effort: 'high', instructions: '' };
    expect(editableConfigSchema.safeParse({ ...settings, cageEditor: editor }).success).toBe(true);
    expect(editableConfigSchema.safeParse({ ...settings, cageEditor: { ...editor, model: 'gemini-4-carbon' } }).success).toBe(true);
    expect(editableConfigSchema.safeParse({ ...settings, cageEditor: { ...editor, model: null } }).success).toBe(true);
    const value = await request(); value.run.role = 'cageEditor'; value.run.binding.model = 'neon'; value.run.binding.effort = 'high';
    const worker = await adapter();
    vi.spyOn(worker, 'probe').mockResolvedValue({ tool: 'antigravity', command: value.profile.command, available: true, detail: '', reviewSupported: true,
      defaultModel: editor.model, models: [{ id: editor.model, efforts: ['high'] }, { id: 'gemini-pro-orchestrator-neon', efforts: [] }] });
    const handle = await worker.start(value, () => undefined);
    expect((await handle.done).state).toBe('succeeded');
    const report = JSON.parse(await readFile(join(value.task.project.root, 'acp-report.json'), 'utf8'));
    expect(report.args.slice(report.args.indexOf('--model'), report.args.indexOf('--effort') + 2)).toEqual(['--model', editor.model, '--effort', 'high']);
  });
  it('finds the native binary at the same location used by the installed plugin', async () => {
    const home = await mkdtemp(join(tmpdir(), 'helper-agy-path-')); roots.push(home);
    vi.stubEnv('ANTIGRAVITY_TEST_HOME', home); vi.stubEnv('PATH', '');
    const command = join(home, '.gemini', 'bin', process.platform === 'win32' ? 'agy.exe' : 'agy');
    await mkdir(dirname(command), { recursive: true }); await writeFile(command, 'native fixture');
    const paths = await discoverPaths();
    expect(paths.antigravity).toBe(command);
  });
  it('probes model-specific thinking levels without prompting or authenticating another method', async () => {
    const value = await request();
    const capabilities = await (await adapter()).probe(value.profile);
    expect(capabilities).toMatchObject({ tool: 'antigravity', reviewSupported: true, models: [{ id: 'gemini-a', efforts: ['low', 'high'] }, { id: 'gemini-b', efforts: ['high', 'xhigh'] }] });
  });
  it('uses the plugin login directory, selects fresh thinking options and resumes only the specified session', async () => {
    const value = await request(); value.resumeSession = 'specific-session'; value.run.binding.model = 'gemini-b'; value.run.binding.effort = 'xhigh';
    const events: WorkerEvent[] = []; const handle = await (await adapter()).start(value, event => events.push(event));
    expect(await handle.done).toMatchObject({ state: 'succeeded', text: 'ANTIGRAVITY_OK' });
    const report = JSON.parse(await readFile(join(value.task.project.root, 'acp-report.json'), 'utf8'));
    expect(report.args).toEqual(['acp', '--app-data-dir', 'antigravity']);
    expect(report.loaded).toBe('specific-session'); expect(report.config).toMatchObject({ model: 'gemini-b', thought_level: 'xhigh', mode: 'default' });
    expect(events).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'session', text: 'specific-session' }), expect.objectContaining({ kind: 'model', text: 'gemini-b' })]));
  });
  it.each(['reviewer', 'planReviewer'] as const)('sets plan mode and refuses writes for %s', async role => {
    const value = await request('WRITE_PROBE'); value.run.role = role;
    const handle = await (await adapter()).start(value, () => undefined);
    expect((await handle.done).state).toBe('needs_input');
    await expect(readFile(join(value.task.project.root, 'written.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(JSON.parse(await readFile(join(value.task.project.root, 'acp-report.json'), 'utf8')).config.mode).toBe('plan');
  });
  it('uses native headless permission rules for review and resumes only the explicit conversation', async () => {
    const value = await request('HELLO', 'reviewer'); value.resumeSession = 'specific-review';
    const handle = await (await adapter()).start(value, () => undefined);
    expect(await handle.done).toMatchObject({ state: 'succeeded', text: '{"findings":[]}' });
    const report = JSON.parse(await readFile(join(value.task.project.root, 'acp-report.json'), 'utf8'));
    expect(report.args).not.toContain('acp'); expect(report.args).not.toContain('--continue'); expect(report.args).not.toContain('--dangerously-skip-permissions');
    expect(report.args).toEqual(expect.arrayContaining(['--input-format', 'stream-json', '--conversation', 'specific-review', '--mode', 'plan']));
    const settings = JSON.parse(report.args[report.args.indexOf('--settings') + 1]);
    expect(settings.permissions.ask).toEqual(expect.arrayContaining(['write_file(*)', 'unsandboxed(*)', 'mcp(*)']));
    expect(settings.toolPermission).toBe('request-review');
    const queries = settings.permissions.allow.map((rule: string) => new RegExp(rule.slice('command(regex:'.length, -1)));
    for (const command of ['rg --files', 'git --no-pager diff --no-ext-diff --no-textconv']) {
      expect(queries.some((query: RegExp) => query.test(command))).toBe(true);
      expect(queries.some((query: RegExp) => query.test(command + ' > output'))).toBe(false);
    }
    expect(settings.permissions.deny).toBeUndefined();
  });
  it('allows the configured executor to edit within its project', async () => {
    const value = await request('WRITE_PROBE'); const handle = await (await adapter()).start(value, () => undefined);
    expect((await handle.done).state).toBe('succeeded'); expect(await readFile(join(value.task.project.root, 'written.txt'), 'utf8')).toBe('written');
  });
  it.each([['npm test', 'succeeded'], ['npm run other', 'needs_input']])('checks the exact script command %s', async (command, state) => {
    const value = await request('EXECUTE_PROBE');
    value.run.role = 'scriptExecutor';
    value.run.scriptCommand = command;
    const handle = await (await adapter()).start(value, () => undefined);
    expect((await handle.done).state).toBe(state);
  });
  it('allows native executor validation commands which do not carry locations', async () => {
    const value = await request('EXECUTE_PROBE'); const handle = await (await adapter()).start(value, () => undefined);
    expect((await handle.done).state).toBe('succeeded');
  });
  it.each(['reviewer', 'planReviewer'] as const)('denies location-less commands for %s', async role => {
    const value = await request('EXECUTE_PROBE'); value.run.role = role;
    const handle = await (await adapter()).start(value, () => undefined);
    expect((await handle.done).state).toBe('needs_input');
  });
  it.each(['WRITE_OUTSIDE', 'WRITE_NO_LOCATIONS'] as const)('refuses executor edits without an in-project target: %s', async prompt => {
    const value = await request(prompt); const handle = await (await adapter()).start(value, () => undefined);
    expect((await handle.done).state).toBe('needs_input');
  });
  it('refuses unsupported effort after switching model instead of silently lowering it', async () => {
    const value = await request(); value.run.binding.model = 'gemini-b'; value.run.binding.effort = 'low';
    await expect((await adapter()).start(value, () => undefined)).rejects.toThrow(/等级|effort|支持/);
  });
  it.each([['executor', 'FAIL_AUTH'], ['executor', 'CLOSE_EARLY'], ['reviewer', 'FAIL_AUTH'], ['reviewer', 'CLOSE_EARLY']] as const)('reports %s %s without treating it as successful completion', async (role, prompt) => {
    const value = await request(prompt, role); const handle = await (await adapter()).start(value, () => undefined);
    expect((await handle.done).state).toBe(prompt === 'FAIL_AUTH' ? 'needs_input' : 'unknown');
  });
  it.each(['executor', 'reviewer'] as const)('cancels only the owned %s worker and reports confirmed termination', async role => {
    const value = await request('LONG', role); const handle = await (await adapter()).start(value, () => undefined);
    expect(await handle.cancel()).toBe(true); expect((await handle.done).state).toBe('cancelled');
  });
  it('does not overwrite a headless protocol error with a later SUCCESS in the same chunk', async () => {
    const value = await request('MALFORMED', 'reviewer'); const handle = await (await adapter()).start(value, () => undefined);
    expect((await handle.done).state).toBe('unknown');
  });
  it('bounds initialization before a cancellable worker handle exists', async () => {
    const value = await request();
    const hanging: Launcher = (_command, args, options) => launcher(_command, [...args, '--hang-setup'], options);
    const { AntigravityAdapter } = await import('../src/agents/adapters/antigravity');
    await expect(new AntigravityAdapter(hanging, 100).start(value, () => undefined)).rejects.toThrow(/超时|closed|timeout/i);
  });
  it('persists the selected tool and executes it through the existing client, host and runner', async () => {
    const value = await request(); const worker = await adapter();
    const directory = join(value.task.project.root, 'team-data');
    const host = await startAgentHost({ directory, build: 'antigravity-test', adapters: { antigravity: worker, codex: worker, claude: worker, grok: worker } });
    const client = new AgentClient(directory, process.execPath, 'unused', 'antigravity-test');
    let taskId: string | undefined;
    try {
      const settings = emptySettings(); settings.enabled = true; settings.executor = { tool: 'antigravity', model: 'gemini-b', effort: 'xhigh', instructions: '' }; settings.tools.antigravity = process.execPath;
      const config = await client.saveProjectConfig(value.task.project.root, settings, 0);
      expect((await client.getProjectConfig(value.task.project.root))?.settings.executor).toEqual(settings.executor);
      expect((await client.capabilities('antigravity', process.execPath)).tool).toBe('antigravity');
      const task = await client.createTask({ root: value.task.project.root, goal: 'test fourth tool', scope: ['.'], criteria: [{ id: 'C1', description: 'fixture completed' }] }); taskId = task.id;
      const started = await client.runRole({ taskId, stepKey: 'antigravity-1', role: 'executor', expectedRevision: config.revision, prompt: 'HELLO' });
      let page = await client.getRun(taskId, started.id);
      for (let index = 0; index < 20 && ['queued', 'running'].includes(page.run.state); index++) { await new Promise(resolve => setTimeout(resolve, 50)); page = await client.getRun(taskId, started.id); }
      expect(page.run).toMatchObject({ state: 'succeeded', result: 'ANTIGRAVITY_OK', binding: { tool: 'antigravity', model: 'gemini-b', effort: 'xhigh' } });
    } finally { if (taskId) await host.runner.cancelTask(taskId); await client.dispose(); await host.close(); }
  });
});
