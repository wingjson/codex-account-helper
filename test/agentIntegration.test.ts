import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { applyProjectIntegration, projectIntegrationChanges } from '../src/agents/integration';
const roots:string[]=[];
const template=resolve('media/codex-team/SKILL.md');
afterEach(async()=>{for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});});
async function setup(){const root=await mkdtemp(join(tmpdir(),'helper-agent-integration-'));roots.push(root);return root;}
describe('project-only Codex integration',()=>{
 it('preserves existing rules, previews owned changes and makes enable/disable idempotent',async()=>{
  const root=await setup();const original='# Existing project rules\r\nKeep user changes.\r\n';await writeFile(join(root,'AGENTS.md'),original);
  const first=await projectIntegrationChanges(root,true,template);expect(first).toHaveLength(2);expect(first.find(x=>x.path.endsWith('AGENTS.md'))?.before).toBe(original);
  await applyProjectIntegration(root,true,template);const enabled=await readFile(join(root,'AGENTS.md'),'utf8');expect(enabled.startsWith(original)).toBe(true);
  expect(await projectIntegrationChanges(root,true,template)).toHaveLength(0);
  await applyProjectIntegration(root,false,template);expect(await readFile(join(root,'AGENTS.md'),'utf8')).toBe(original);
  await expect(readFile(join(root,'.agents','skills','codex-team','SKILL.md'))).rejects.toMatchObject({code:'ENOENT'});
  await applyProjectIntegration(root,false,template);
 });
 it('refuses to overwrite a user-owned skill with the same name',async()=>{
  const root=await setup();const path=join(root,'.agents','skills','codex-team');await mkdir(path,{recursive:true});await writeFile(join(path,'SKILL.md'),'user skill');
  await expect(applyProjectIntegration(root,true,template)).rejects.toThrow(/已有|占用|覆盖/);
  expect(await readFile(join(path,'SKILL.md'),'utf8')).toBe('user skill');
  await applyProjectIntegration(root,false,template);
  expect(await readFile(join(path,'SKILL.md'),'utf8')).toBe('user skill');
 });
 it('writes the explicit target root rather than inheriting a parent workspace root',async()=>{
  const root=await setup();await applyProjectIntegration(root,true,template);
  expect(await readFile(join(root,'AGENTS.md'),'utf8')).toContain(JSON.stringify(root));
 });
 it('does not follow a project metadata junction outside the selected root',async()=>{
  const root=await setup();const outside=await setup();await symlink(outside,join(root,'.agents'),'junction');
  await expect(applyProjectIntegration(root,true,template)).rejects.toThrow(/链接|范围|目录/);
 });
});
