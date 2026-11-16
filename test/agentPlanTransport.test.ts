import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { startAgentHost } from '../src/agents/host';
import { AgentClient } from '../src/agents/client';
import { createTeamServer } from '../src/agents/mcp';
import { emptySettings, type TaskRecord, type WorkerAdapter } from '../src/agents/contracts';

const roots: string[] = []; const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) { await close(); } for (const root of roots.splice(0)) { await rm(root, { recursive: true, force: true }); } });

describe('planning transport', () => {
  it('carries plan flags, independent role and explicit parent finalization over MCP and the real host connection', async () => {
    const root = await mkdtemp(join(tmpdir(), 'helper-plan-transport-')); roots.push(root); await writeFile(join(root, 'work.txt'), 'user content');
    const directory = join(root, 'private');
    const adapter: WorkerAdapter = {
      async probe(profile) { return { tool: 'codex', command: profile.command, available: true, detail: 'fixture', models: [], reviewSupported: true }; },
      async start() { return { pid: process.pid, done: Promise.resolve({ state: 'succeeded', text: '{"findings":[]}', reason: '' }), async cancel() { return true; } }; },
    };
    const host = await startAgentHost({ directory, build: 'plan-fixture', adapters: { codex: adapter, claude: adapter, grok: adapter } }); cleanup.push(() => host.close());
    const local = new AgentClient(directory, process.execPath, 'unused', 'plan-fixture'); cleanup.push(async () => local.dispose());
    const binding = { tool: 'codex' as const, model: null, effort: null, instructions: '' };
    const config = await local.saveProjectConfig(root, { ...emptySettings(), enabled: true, executor: binding, reviewer: null, planReviewer: binding, tools: { codex: process.execPath, claude: null, grok: null } }, 0);
    expect((await local.getProjectConfig(root))?.settings.planReviewer).toEqual(binding);
    const server = createTeamServer(local); const client = new Client({ name: 'plan-parent', version: '1' });
    const [left, right] = InMemoryTransport.createLinkedPair(); await server.connect(left); await client.connect(right); cleanup.push(() => server.close()); cleanup.push(() => client.close());
    expect((await client.listTools()).tools.map(tool => tool.name)).toContain('finalize_plan');
    const created = await client.callTool({ name: 'create_task', arguments: { root, goal: 'Implement the request', scope: ['work.txt'], criteria: [{ id: 'C1', description: 'Works' }], planReview: true } });
    expect(created.isError).not.toBe(true); const taskId = JSON.parse(created.content.find(row => row.type === 'text')?.text ?? '{}').taskId;
    const run = await local.runRole({ taskId, stepKey: 'plan', role: 'planReviewer', prompt: 'Inspect this scoped draft without writing.', expectedRevision: config.revision });
    for (let n = 0; n < 30; n++) { if ((await local.getRun(taskId, run.id, 0, 1000)).run.state === 'succeeded') { break; } }
    const approval = { taskId, reviewRunId: run.id, finalPlan: 'Change work.txt for C1 and run acceptance.', decisionNotes: 'No blocking findings; verify C1 against the final implementation.' };
    const finalized = await client.callTool({ name: 'finalize_plan', arguments: approval }); expect(finalized.isError).not.toBe(true);
    const summary = JSON.parse(finalized.content.find(row => row.type === 'text')?.text ?? '{}'); expect(summary.planApproval).toMatchObject({ reviewRunId: run.id, finalPlan: approval.finalPlan }); expect(summary.planReview).toBe(true);
    const repeated: TaskRecord = await local.finalizePlan(approval); expect(repeated.planApproval?.finalPlan).toBe(approval.finalPlan);
    const execute = await local.runRole({ taskId, stepKey: 'execute', role: 'executor', prompt: 'Implement approved scope.', expectedRevision: config.revision }); expect(execute.prompt).toContain(approval.finalPlan);
    for (let n = 0; n < 30; n++) { if ((await local.getRun(taskId, execute.id, 0, 1000)).run.state === 'succeeded') { break; } }
  });
});
