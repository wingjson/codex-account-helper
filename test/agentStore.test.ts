import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentStore, resolveProject } from '../src/agents/store';
import { emptySettings } from '../src/agents/contracts';

const temporary: string[] = [];
async function setup() {
  const base = await mkdtemp(join(tmpdir(), 'helper-agent-store-'));
  temporary.push(base);
  const root = join(base, 'project');
  await mkdir(root);
  return { base, root, store: new AgentStore(join(base, 'private')) };
}
const values = () => ({
  enabled: true,
  executor: { tool: 'grok' as const, model: null, effort: 'low', instructions: '' },
  reviewer: null,
  tools: { codex: null, claude: null, grok: null },
  limits: { reworks: 2, runMinutes: 30, taskMinutes: 90 },
});
afterEach(async () => { for (const path of temporary.splice(0)) await rm(path, { recursive: true, force: true }); });

describe('project roles', () => {
  it('persists unlimited time settings as the default while rejecting negative limits', async () => {
    const { root, store } = await setup();const defaults=emptySettings();
    const saved=await store.saveProjectConfig(root,{...values(),limits:defaults.limits},0);
    expect(saved.settings.limits).toEqual({reworks:2,runMinutes:0,taskMinutes:0});
    expect((await store.getProjectConfig(root))?.settings.limits).toEqual(saved.settings.limits);
    await expect(store.saveProjectConfig(root,{...values(),limits:{reworks:2,runMinutes:-1,taskMinutes:0}},1)).rejects.toThrow();
  });
  it('remembers a custom rework count even when the user enables unlimited reworks', async () => {
    const { root, store } = await setup();
    const limits = { ...values().limits, reworks: 99, unlimitedReworks: true };
    await store.saveProjectConfig(root, { ...values(), limits }, 0);
    expect((await store.getProjectConfig(root))?.settings.limits).toEqual(limits);
  });
  it('uses physical project identity across junctions, not window identity', async () => {
    const { base, root } = await setup();
    const alias = join(base, 'alias');
    await symlink(root, alias, 'junction');
    expect((await resolveProject(root)).id).toBe((await resolveProject(alias)).id);
    if (process.platform === 'win32') expect((await resolveProject(root.toUpperCase())).id).toBe((await resolveProject(root)).id);
    const other = join(base, 'other-worktree'); await mkdir(other);
    expect((await resolveProject(other)).id).not.toBe((await resolveProject(root)).id);
  });
  it('persists project choices with optimistic revisions and preserves the winner', async () => {
    const { base, root, store } = await setup();
    expect(await store.getProjectConfig(root)).toBeNull();
    const first = await store.saveProjectConfig(root, values(), 0);
    expect(first.revision).toBe(1);
    const outcomes = await Promise.allSettled([
      store.saveProjectConfig(root, { ...values(), reviewer: { ...values().executor, tool: 'codex', effort: 'high' } }, 1),
      store.saveProjectConfig(root, { ...values(), executor: { ...values().executor, effort: 'medium' } }, 1),
    ]);
    expect(outcomes.filter(x => x.status === 'fulfilled')).toHaveLength(1);
    expect((await store.getProjectConfig(root))?.revision).toBe(2);
    const other = join(base, 'project-b'); await mkdir(other);
    expect(await store.getProjectConfig(other)).toBeNull();
    expect((await store.projectConfigs()).map(item=>item.project.id)).toEqual([first.project.id]);
  });
  it('rejects secrets, shell templates, invalid limits and enabling unselected roles', async () => {
    const { root, store } = await setup();
    await expect(store.saveProjectConfig(root, { ...values(), token: 'never-persist' }, 0)).rejects.toThrow();
    await expect(store.saveProjectConfig(root, { ...values(), executor: { ...values().executor, command: 'echo bad' } }, 0)).rejects.toThrow();
    for (const reworks of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, null]) {
      await expect(store.saveProjectConfig(root, { ...values(), limits: { ...values().limits, reworks } }, 0)).rejects.toThrow();
    }
    await expect(store.saveProjectConfig(root, { ...values(), limits: { ...values().limits, unlimitedReworks: 'false' } }, 0)).rejects.toThrow();
    await expect(store.saveProjectConfig(root, { ...values(), executor: null }, 0)).rejects.toThrow();
    expect(await store.getProjectConfig(root)).toBeNull();
  });
  it('reports corrupted records instead of silently restoring defaults', async () => {
    const { base, root, store } = await setup();
    const project = await resolveProject(root);
    await store.saveProjectConfig(root, values(), 0);
    await writeFile(join(base, 'private', 'projects', `${project.id}.json`), '{broken');
    await expect(store.getProjectConfig(root)).rejects.toThrow();
  });
});
