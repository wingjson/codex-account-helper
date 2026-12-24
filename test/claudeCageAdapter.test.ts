import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { ClaudeCageAdapter } from '../src/agents/adapters/claudeCage';
import type { Launcher } from '../src/agents/adapters/process';
import { workerRequest } from './agentFixtures';

vi.mock('node:fs/promises', async original => {
  const actual = await original<typeof import('node:fs/promises')>();
  return { ...actual, readFile: async (file: Parameters<typeof actual.readFile>[0], options: Parameters<typeof actual.readFile>[1]) =>
    file.toString().endsWith('cage-tw-exit.sha256')
      ? createHash('sha256').update(JSON.stringify(['fixture', '192.0.2.1'])).digest('hex')
      : actual.readFile(file, options) };
});

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

async function setup(mode = '') {
  const root = await mkdtemp(join(tmpdir(), 'helper-cage-account-')); roots.push(root);
  const request = workerRequest(root, 'claude', 'reviewer', '請確認這份摘要。');
  request.run.binding.tool = 'claude-cage';
  const launcher: Launcher = (_command, args, options) => spawn(process.execPath, [resolve('test/fixtures/agents/cage.cjs'), ...args], {
    ...options, stdio: 'pipe', env: { ...options.env, CAGE_TEST_ROOT: root, CAGE_TEST_MODE: mode },
  });
  const calls = async (): Promise<{ args: string[]; input: string; cwd: string }[]> =>
    (await readFile(join(root, 'calls.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  return { request, adapter: new ClaudeCageAdapter(launcher), calls };
}

it.each(['', 'additional-account'])('refreshes the managed account and sends once with that login profile (%s)', async mode => {
  const { request, adapter, calls } = await setup(mode);
  expect(await (await adapter.start(request, () => {})).done).toMatchObject({ state: 'succeeded', text: '已确认摘要。' });
  const operations = await calls();
  const refresh = operations.filter(call => call.args[2] === 'claude-accounts.change');
  expect(refresh).toHaveLength(1);
  expect(JSON.parse(refresh[0].input)).toEqual({ action: 'refresh', id: 'a'.repeat(24) });
  const sends = operations.filter(call => call.args.includes('-p'));
  expect(sends).toHaveLength(1);
  const args = sends[0].args;
  expect(args[args.indexOf('cage-private-claude') + 1]).toBe('b'.repeat(24));
  expect(args).toContain('--no-session-persistence');
  expect(args).toContain('--strict-mcp-config');
  expect(sends[0].input).toBe(request.run.prompt);
  expect(operations.some(call => call.args.includes('projects.create'))).toBe(false);
});

it.each(['claude-opus-5-6', 'claude-sonnet-5-6'])('offers %s alongside aliases and forwards the chosen version and effort unchanged', async model => {
  const { request, adapter, calls } = await setup();
  const options = await adapter.probe(request.profile);
  expect(options.models.map(entry => entry.id)).toEqual(expect.arrayContaining(['haiku', 'sonnet', 'opus', 'fable', model]));
  expect(options.models.find(entry => entry.id === model)?.efforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
  request.run.role = 'planReviewer2';
  request.run.binding.model = model;
  request.run.binding.effort = 'medium';
  expect(await (await adapter.start(request, () => {})).done).toMatchObject({ state: 'succeeded' });
  const sends = (await calls()).filter(call => call.args.includes('-p'));
  expect(sends).toHaveLength(1);
  expect(sends[0].args.slice(-4)).toEqual(['--model', model, '--effort', 'medium']);
});

it('rejects an unknown Cage model before contacting the guest', async () => {
  const { request, adapter, calls } = await setup();
  request.run.binding.model = 'claude-opus-unknown';
  await expect(adapter.start(request, () => {})).rejects.toThrow('模型');
  await expect(calls()).rejects.toMatchObject({ code: 'ENOENT' });
});

it.each(['reserved', 'profile-changed', 'refresh-fails'])('does not send after %s and does not replay the refresh', async mode => {
  const { request, adapter, calls } = await setup(mode);
  await expect(adapter.start(request, () => {})).rejects.toThrow();
  const operations = await calls();
  expect(operations.filter(call => call.args[2] === 'claude-accounts.change')).toHaveLength(1);
  expect(operations.some(call => call.args.includes('-p'))).toBe(false);
});

it.each(['', 'reconnect'])('greets once in Taiwan Traditional Chinese without a Cage project (%s)', async mode => {
  const { request, adapter, calls } = await setup(mode);
  expect(await adapter.greet(request.profile)).toBe('已确认摘要。');
  const operations = await calls();
  expect(operations.some(call => call.args.some(arg => arg.includes('projects')))).toBe(false);
  expect(operations.filter(call => call.args[2] === 'proxy.status')).toHaveLength(mode ? 3 : 2);
  expect(operations.filter(call => call.args[2] === 'claude-accounts.change')).toHaveLength(1);
  const sends = operations.filter(call => call.args.includes('-p'));
  expect(sends).toHaveLength(1);
  expect(sends[0].cwd).toBe(dirname(request.profile.command));
  expect(sends[0].args.at(-1)).toMatch(/臺灣.*繁體中文/);
  expect(sends[0].input).toContain('想確認一下連線有沒有通');
  expect(sends[0].args).toContain('--no-session-persistence');
  expect(sends[0].args[sends[0].args.indexOf('cage-private-claude') + 1]).toBe('b'.repeat(24));
});

it.each([['offline', 3, 0], ['closed', 1, 0], ['reserved', 1, 0], ['profile-changed', 1, 0],
  ['lost-result', 2, 1], ['error-auth', 2, 1], ['error-details', 2, 1]] as const)(
  'bounds read-only connection checks and never replays a greeting (%s)', async (mode, checks, sends) => {
    const { adapter, request, calls } = await setup(mode);
    await expect(adapter.greet(request.profile)).rejects.toThrow();
    const operations = await calls();
    expect(operations.filter(call => call.args[2] === 'proxy.status')).toHaveLength(checks);
    expect(operations.filter(call => call.args.includes('-p'))).toHaveLength(sends);
  });

it('stops before another connection check when a review is cancelled', async () => {
  const { request, adapter, calls } = await setup('reconnect');
  const isStopped = () => existsSync(join(request.task.project.root, 'calls.jsonl'));
  await expect(adapter.start({ ...request, isStopped }, () => {})).rejects.toThrow('已停止');
  const operations = await calls();
  expect(operations.filter(call => call.args[2] === 'proxy.status')).toHaveLength(1);
  expect(operations.some(call => call.args.includes('-p'))).toBe(false);
});

it('reports the actual failed Claude result fields while hiding credentials and personal details', async () => {
  const { request, adapter, calls } = await setup('error-details');
  const result = await (await adapter.start(request, () => {})).done;
  expect(result.state).toBe('failed');
  expect(result.reason).toContain('error_during_execution');
  expect(result.reason).toContain('HTTP 503');
  expect(result.reason).toContain('Upstream connection failed');
  for (const secret of ['private-secret', 'private-key', 'claude@example.invalid', 'C:/Users/Private', 'private.example', 'abc.def.secret']) {
    expect(result.reason).not.toContain(secret);
  }
  expect(result.text).toBe('');
  expect((await calls()).filter(call => call.args.includes('-p'))).toHaveLength(1);
});

it.each([
  ['error-auth', 'needs_input', 'HTTP 401', 'Authentication failed'],
  ['error-result', 'failed', 'success', 'Requested model is unavailable'],
])('reports %s without dropping the returned explanation or sending again', async (mode, state, code, detail) => {
  const { request, adapter, calls } = await setup(mode);
  const result = await (await adapter.start(request, () => {})).done;
  expect(result.state).toBe(state);
  expect(result.reason).toContain(code);
  expect(result.reason).toContain(detail);
  expect((await calls()).filter(call => call.args.includes('-p'))).toHaveLength(1);
});

it('reads fresh official usage when Cage retains an old weekly cache timestamp', async () => {
  const { request, adapter, calls } = await setup('live-ok');
  expect(await (await adapter.start(request, () => {})).done).toMatchObject({ state: 'succeeded' });
  const operations = await calls();
  const checks = operations.filter(call => call.args[3] === 'python3');
  expect(checks).toHaveLength(1);
  expect(checks[0].args.slice(-2)).toEqual(['b'.repeat(24), createHash('sha256').update('claude@example.invalid\nfixture-org').digest('hex')]);
  expect(checks[0].input).toBe('');
  expect(operations.filter(call => call.args.includes('-p'))).toHaveLength(1);
});

it.each(['live-reserved', 'live-missing', 'live-identity'])('does not send when the live usage check reports %s', async mode => {
  const { request, adapter, calls } = await setup(mode);
  await expect(adapter.start(request, () => {})).rejects.toThrow();
  const operations = await calls();
  expect(operations.filter(call => call.args[3] === 'python3')).toHaveLength(1);
  expect(operations.some(call => call.args.includes('-p'))).toBe(false);
});

it('retains fresh verified windows within the same run while the Cage cache stays old', async () => {
  const { request, adapter, calls } = await setup('live-watch');
  expect(await (await adapter.start(request, () => {})).done).toMatchObject({ state: 'succeeded' });
  const operations = await calls();
  expect(operations.filter(call => call.args[2] === 'claude-accounts.get')).toHaveLength(2);
  expect(operations.filter(call => call.args[2] === 'claude-accounts.change')).toHaveLength(1);
  expect(operations.filter(call => call.args[3] === 'python3')).toHaveLength(1);
  expect(operations.filter(call => call.args.includes('-p'))).toHaveLength(1);
}, 30000);

it('monitors the sending account instead of switching to another ready account mid-request', async () => {
  const { request, adapter, calls } = await setup('watch-account');
  const result = await (await adapter.start(request, () => {})).done;
  expect(result).toMatchObject({ state: 'needs_input', reason: '無法取得 Cage 額度，已停止呼叫。' });
  const operations = await calls();
  expect(operations.filter(call => call.args.includes('-p'))).toHaveLength(1);
  expect(operations.filter(call => call.args[2] === 'claude-accounts.get')).toHaveLength(2);
  expect(operations.filter(call => call.args[2] === 'claude-accounts.change')).toHaveLength(0);
}, 30000);
