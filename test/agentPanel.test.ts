import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { AgentPanel } from '../src/agents/panel';
import { AgentClient } from '../src/agents/client';
import { startAgentHost } from '../src/agents/host';
const roots:string[]=[];const cleanup:(()=>Promise<void>)[]=[];
afterEach(async()=>{for(const action of cleanup.splice(0))await action();for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});});
describe('project role configuration controller',()=>{
 it('saves arbitrary role choices, previews project rules and rejects a forged project path',async()=>{
  const root=await mkdtemp(join(tmpdir(),'helper-agent-panel-'));roots.push(root);const data=join(root,'private');
  const host=await startAgentHost({directory:data,build:'test'});cleanup.push(()=>host.close());
  const client=new AgentClient(data,process.execPath,'unused','test');cleanup.push(async()=>client.dispose());
  const panel=new AgentPanel(client,{roots:()=>[{root,label:'project'}],paths:async()=>({node:process.execPath,codex:process.execPath,claude:process.execPath,grok:process.execPath}),templatePath:resolve('media/codex-team/SKILL.md'),register:async()=>false});
  const state=await panel.handle({type:'team_ready'});expect(state).toMatchObject({root,config:null});
  const settings={enabled:true,executor:{tool:'codex',model:'gpt-6.1-sol',effort:'high',instructions:'execute'},reviewer:{tool:'grok',model:'grok-test',effort:'low',instructions:'review'},tools:{codex:process.execPath,claude:process.execPath,grok:process.execPath},limits:{reworks:2,runMinutes:30,taskMinutes:90}};
  await panel.handle({type:'team_save',root,settings,expectedRevision:0});
  expect((await client.getProjectConfig(root))?.settings.executor?.tool).toBe('codex');
  expect((await client.getProjectConfig(root))?.settings.reviewer?.tool).toBe('grok');
  expect(await readFile(join(root,'AGENTS.md'),'utf8')).toContain('codex_team');
  await expect(panel.handle({type:'team_save',root:join(root,'forged'),settings,expectedRevision:1})).rejects.toThrow(/项目|目录/);
  await expect(panel.handle({type:'team_save',root,settings,expectedRevision:0})).rejects.toThrow(/配置|变化/);
 });
});
