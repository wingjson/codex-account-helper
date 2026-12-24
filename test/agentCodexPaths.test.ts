import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { AgentClient } from '../src/agents/client';
import { startAgentHost } from '../src/agents/host';
import { AgentPanel } from '../src/agents/panel';
import { CodexAdapter } from '../src/agents/adapters/codex';
import { ClaudeAdapter } from '../src/agents/adapters/claude';
import { resolveExtensionCommand } from '../src/agents/paths';
import type { Launcher } from '../src/agents/adapters/process';

const roots: string[] = [];
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const action of cleanup.splice(0).reverse()) await action();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'helper-codex-paths-')); roots.push(root);
  const extensions = join(root, 'extensions');
  const oldCommand = join(extensions, 'openai.chatgpt-26.1021.22027', 'bin', 'windows-x86_64', 'codex.exe');
  const currentCommand = join(extensions, 'openai.chatgpt-26.1111.21308-win32-x64', 'bin', 'windows-x86_64', 'codex.exe');
  await mkdir(dirname(currentCommand), { recursive: true }); await writeFile(currentCommand, 'native fixture');
  await writeFile(join(extensions, 'extensions.json'), JSON.stringify([{ identifier: { id: 'openai.chatgpt' }, version: '26.1111.21308', relativeLocation: 'openai.chatgpt-26.1111.21308-win32-x64' }]));
  const home = join(root, 'codex-home'); await mkdir(home);
  await writeFile(join(home, 'models_cache.json'), JSON.stringify({ models: [{ slug: 'gpt-6.1-sol', supported_reasoning_levels: [{ effort: 'ultra' }] }] }));
  vi.stubEnv('CODEX_HOME', home);
  const commands: string[] = [];
  const launcher: Launcher = (command, args, options) => {
    commands.push(command);
    return spawn(process.execPath, [resolve('test/fixtures/agents/fake-worker.cjs'), 'codex', ...args], { ...options, stdio: 'pipe' });
  };
  const codex = new CodexAdapter(launcher);
  const directory = join(root, 'private');
  const claude = new ClaudeAdapter((_command,args,options) => spawn(process.execPath,[resolve('test/fixtures/agents/fake-worker.cjs'),'claude',...args],{...options,stdio:'pipe'}));
  const host = await startAgentHost({ directory, build: 'paths-test', adapters: { codex, claude, grok: codex } });
  cleanup.push(() => host.close());
  const client = new AgentClient(directory, process.execPath, 'unused', 'paths-test'); cleanup.push(async () => client.dispose());
  const config = await client.saveProjectConfig(root, { enabled: true, executor: { tool: 'codex', model: 'gpt-6.1-sol', effort: 'ultra', instructions: 'execute' }, reviewer: null, tools: { codex: oldCommand, claude: null, grok: null }, limits: { reworks: 2, runMinutes: 0, taskMinutes: 0 } }, 0);
  const panel = new AgentPanel(client, { roots: () => [{ root, label: 'project' }], paths: async () => ({ node: process.execPath, codex: currentCommand, claude: null, grok: null }), templatePath: resolve('media/codex-team/SKILL.md'), register: async () => false });
  return { root, extensions, oldCommand, currentCommand, home, client, panel, config, commands };
}

it('discovers Claude 5.6 after a Claude Code upgrade without overwriting a custom CLI or saved roles', async () => {
  const { root, extensions, client, config, currentCommand } = await setup();
  const location = 'anthropic.claude-code-2.1.353-win32-x64';
  const binary = join('resources','native-binary','claude.exe');
  const old = join(extensions,'anthropic.claude-code-2.1.327-win32-x64',binary);
  const current = join(extensions,location,binary);
  await mkdir(dirname(current), { recursive: true });
  await writeFile(current,'fixture');
  await writeFile(join(extensions,'extensions.json'), JSON.stringify([{ identifier:{id:'anthropic.claude-code'}, relativeLocation:location }]));
  const executor = {tool:'claude' as const,model:'claude-sonnet-5-6',effort:'medium',instructions:''};
  const saved = await client.saveProjectConfig(root,{...config.settings,executor,tools:{...config.settings.tools,claude:old}},config.revision);
  const panel = new AgentPanel(client,{roots:()=>[{root,label:'project'}],paths:async()=>({node:process.execPath,codex:currentCommand,claude:current,grok:null}),templatePath:resolve('media/codex-team/SKILL.md'),register:async()=>false});
  expect((await panel.state()).config?.settings.tools.claude).toBe(current);
  expect((await client.capabilities('claude',old)).models.map(model=>model.id)).toContain(executor.model);
  const task = await client.createTask({root,goal:'Claude upgrade',scope:['result.txt'],criteria:[{id:'C1',description:'use selected model'}]});
  const run = await client.runRole({taskId:task.id,stepKey:'upgraded',role:'executor',prompt:'HELLO',expectedRevision:saved.revision});
  let page = await client.getRun(task.id,run.id,0,1000);
  while (['queued','running'].includes(page.run.state)) page = await client.getRun(task.id,run.id,page.cursor,1000);
  expect(page.run).toMatchObject({state:'succeeded',command:current,binding:executor});
  expect(await client.getProjectConfig(root)).toEqual(saved);
  const custom = join(root,'custom','claude.exe');
  expect(await resolveExtensionCommand('claude',custom,current)).toBe(custom);
  expect(await resolveExtensionCommand('claude',old,custom)).toBe(old);
});

describe('Codex extension upgrades across project configurations', () => {
  it('displays the current executable without rewriting the saved project roles or revision', async () => {
    const { panel, client, root, config, currentCommand, oldCommand } = await setup();
    expect(await panel.state()).toMatchObject({ config: { revision: 1, settings: { ...config.settings, tools: { ...config.settings.tools, codex: currentCommand } } } });
    expect(await client.getProjectConfig(root)).toEqual(config);
    expect((await client.getProjectConfig(root))?.settings.tools.codex).toBe(oldCommand);
  });

  it('reads model capabilities for an old path still held in an unsaved panel', async () => {
    const { panel, oldCommand, currentCommand } = await setup();
    expect(await panel.handle({ type: 'team_capabilities', tool: 'codex', command: oldCommand, requestId: 'old-draft' })).toMatchObject({ capabilities: { command: currentCommand, available: true, models: [{ id: 'gpt-6.1-sol', efforts: ['ultra'] }] } });
  });

  it('resolves capabilities in the standalone host without opening a project panel', async () => {
    const { client, oldCommand, currentCommand } = await setup();
    expect(await client.capabilities('codex', oldCommand)).toMatchObject({ command: currentCommand, models: [{ id: 'gpt-6.1-sol' }] });
  });

  it('saves an old draft using the current executable while preserving model and reasoning choices', async () => {
    const { panel, client, root, config, currentCommand } = await setup();
    await panel.state();
    await panel.handle({ type: 'team_save', root, settings: config.settings, expectedRevision: config.revision });
    expect(await client.getProjectConfig(root)).toMatchObject({ revision: 2, settings: { ...config.settings, tools: { ...config.settings.tools, codex: currentCommand } } });
  });

  it.each([false, true])('launches the registered version even when an older installation still exists: %s', async oldExists => {
    const { root, client, oldCommand, currentCommand, commands, config } = await setup();
    if (oldExists) { await mkdir(dirname(oldCommand), { recursive: true }); await writeFile(oldCommand, 'obsolete native fixture'); }
    const task = await client.createTask({ root, goal: 'path regression', scope: ['result.txt'], criteria: [{ id: 'C1', description: 'launch current native entry' }] });
    const run = await client.runRole({ taskId: task.id, stepKey: 'execute-current', role: 'executor', prompt: 'HELLO', expectedRevision: config.revision });
    let page = await client.getRun(task.id, run.id, 0, 1000);
    for (let n = 0; n < 10 && ['queued', 'running'].includes(page.run.state); n++) page = await client.getRun(task.id, run.id, page.cursor, 1000);
    expect(page.run).toMatchObject({ state: 'succeeded', command: currentCommand, binding: { model: 'gpt-6.1-sol', effort: 'ultra' } });
    expect(commands.length).toBeGreaterThan(0); expect(commands.every(command => command === currentCommand)).toBe(true);
    const launched = JSON.parse(await readFile(join(root, 'launch.json'), 'utf8'));
    expect(launched.args).toContain('model_reasoning_effort="ultra"');
    expect(await client.getProjectConfig(root)).toEqual(config);
  });

  it('preserves an explicit custom executable and reports a missing custom path', async () => {
    const { panel, client, root, config, currentCommand } = await setup();
    const custom = join(root, 'custom', 'codex.exe'); await mkdir(dirname(custom)); await writeFile(custom, 'custom native fixture');
    await client.saveProjectConfig(root, { ...config.settings, tools: { ...config.settings.tools, codex: custom } }, 1);
    expect(await panel.state()).toMatchObject({ config: { settings: { tools: { codex: custom } } } });
    expect(await client.capabilities('codex', custom)).toMatchObject({ command: custom });
    await rm(custom);
    await expect(client.capabilities('codex', custom)).rejects.toThrow();
    expect(currentCommand).not.toBe(custom);
  });

  it.each(['unregistered', 'missing-binary'])('does not run an obsolete installation when the current install is %s', async failure => {
    const { client, extensions, oldCommand, currentCommand } = await setup();
    await mkdir(dirname(oldCommand), { recursive: true }); await writeFile(oldCommand, 'obsolete native fixture');
    if (failure === 'unregistered') await writeFile(join(extensions, 'extensions.json'), '[]');
    else await rm(currentCommand);
    await expect(client.capabilities('codex', oldCommand)).rejects.toThrow(/Codex/);
  });
});
