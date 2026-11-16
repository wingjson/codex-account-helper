import { afterEach, describe, expect, it } from 'vitest';
import { Window } from 'happy-dom';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { AgentPanel, teamMarkup } from '../src/agents/panel';
import { AgentClient } from '../src/agents/client';
import { startAgentHost } from '../src/agents/host';
import type { RoleBinding } from '../src/agents/contracts';
const windows:Window[]=[];
afterEach(async()=>{for(const window of windows.splice(0)){await window.happyDOM.abort();window.close();}});
async function setup(){
 const window=new Window();windows.push(window);const messages:Record<string,unknown>[]=[];
 window.document.body.dataset.pane='accounts';
 window.document.body.innerHTML='<button id="tab-accounts"></button><button id="tab-team"></button><div id="accounts-pane"></div>'+teamMarkup()+['import','refresh','refresh-login','recover','autoSwitchEnabled','autoResumeEnabled','hourlyThreshold','weeklyThreshold','refreshMinutes','currentRefreshSeconds'].map(id=>`<input id="${id}">`).join('');
 Object.assign(window,{acquireVsCodeApi:()=>({postMessage:(value:Record<string,unknown>)=>messages.push(value)})});
 window.eval(await readFile('media/panel.js','utf8')+'\n'+await readFile('media/team.js','utf8'));
 const element=(id:string)=>window.document.getElementById(id)!;
 const deliver=(data:unknown)=>window.dispatchEvent(new window.MessageEvent('message',{data}));
 const change=(id:string,value:string)=>{Object.assign(element(id),{value});element(id).dispatchEvent(new window.Event('change',{bubbles:true}));};
 const state=(revision=1)=>({type:'team_state',roots:[{root:'C:/project',label:'project'}],root:'C:/project',paths:{node:'C:/node.exe',codex:'C:/codex.exe',claude:'C:/claude.exe',grok:'C:/grok.exe'},config:{revision,settings:{enabled:true,executor:{tool:'codex',model:'gpt-6.1-sol',effort:'ultra',instructions:'implement'},planReviewer:null as RoleBinding|null,reviewer:null as RoleBinding|null,tools:{codex:'C:/codex.exe',claude:'C:/claude.exe',grok:'C:/grok.exe'},limits:{reworks:2,runMinutes:30,taskMinutes:90}}},tasks:[],message:'loaded'});
 return {window,messages,element,deliver,change,state};
}
describe('real collaboration form script',()=>{
 it('selects Antigravity with native discovered path and preserves its models and thinking level on save',async()=>{
  const {messages,element,deliver,change,state}=await setup();element('tab-team').click();
  const saved=state();Object.assign(saved.paths,{antigravity:'C:/native/agy.exe'});deliver(saved);
  change('team-executor-tool','antigravity');
  const probe=messages.findLast(x=>x.type==='team_capabilities');expect(probe).toMatchObject({tool:'antigravity',command:'C:/native/agy.exe'});
  deliver({type:'team_capabilities',requestId:probe!.requestId,capabilities:{tool:'antigravity',command:'C:/native/agy.exe',available:true,reviewSupported:true,models:[{id:'gemini-b',efforts:['high','xhigh']}],detail:'native ACP'}});
  change('team-executor-model','gemini-b');change('team-executor-effort','xhigh');element('team-save').click();
  expect(messages.findLast(x=>x.type==='team_save')).toMatchObject({settings:{executor:{tool:'antigravity',model:'gemini-b',effort:'xhigh'},tools:{antigravity:'C:/native/agy.exe',codex:'C:/codex.exe',grok:'C:/grok.exe',claude:'C:/claude.exe'}}});
 });
 it('restores and saves an independent planning reviewer without changing the other roles',async()=>{
  const {messages,element,deliver,state}=await setup();element('tab-team').click();
  const saved=state();saved.config.settings.planReviewer={tool:'claude',model:'provider-planning-model',effort:'high',instructions:'只读审查方案'};saved.config.settings.reviewer={tool:'grok',model:'code-review-model',effort:'low',instructions:'检查代码'};deliver(saved);
  expect(element('team-planReviewer-tool')).not.toBeNull();
  expect((element('team-planReviewer-tool') as HTMLSelectElement).value).toBe('claude');
  expect((element('team-planReviewer-model') as HTMLInputElement).value).toBe('provider-planning-model');
  expect((element('team-planReviewer-effort') as HTMLSelectElement).value).toBe('high');
  expect((element('team-planReviewer-instructions') as HTMLTextAreaElement).value).toBe('只读审查方案');
  element('team-save').click();
  expect(messages.findLast(x=>x.type==='team_save')).toMatchObject({settings:{planReviewer:{tool:'claude',model:'provider-planning-model',effort:'high',instructions:'只读审查方案'},executor:{tool:'codex',model:'gpt-6.1-sol'},reviewer:{tool:'grok',model:'code-review-model'}}});
  expect(messages.some(x=>x.type==='create_task'||x.type==='run_role')).toBe(false);
 });
 it('keeps the planning selection empty to reuse the code reviewer instead of copying its binding',async()=>{
  const {messages,element,deliver,state}=await setup();element('tab-team').click();
  const saved=state();saved.config.settings.reviewer={tool:'grok',model:'code-review-model',effort:'low',instructions:'检查代码'};deliver(saved);
  element('team-save').click();
  expect(messages.findLast(x=>x.type==='team_save')).toMatchObject({settings:{planReviewer:null,reviewer:{tool:'grok',model:'code-review-model'}}});
  expect(element('team-planReviewer-capability').textContent).toContain('沿用代码审查者');
  expect(element('team-planReviewer-capability').textContent).toContain('主 Codex 自行规划');
 });
 it('discovers planning models at the selected tool path and ignores a reply for the previous path',async()=>{
  const {messages,element,deliver,change,state}=await setup();element('tab-team').click();deliver(state());
  expect(element('team-planReviewer-tool')).not.toBeNull();change('team-planReviewer-tool','claude');
  const previous=messages.findLast(x=>x.type==='team_capabilities')!;
  expect(previous).toMatchObject({tool:'claude',command:'C:/claude.exe'});
  change('team-path-claude','C:/new-claude.exe');const current=messages.findLast(x=>x.type==='team_capabilities')!;
  expect(current).toMatchObject({tool:'claude',command:'C:/new-claude.exe'});
  const reply=(request:Record<string,unknown>,id:string)=>deliver({type:'team_capabilities',requestId:request.requestId,tool:'claude',capabilities:{tool:'claude',command:request.command,available:true,reviewSupported:true,models:[{id,efforts:['high','low']}],detail:'native capabilities'}});
  reply(previous,'obsolete-planning-model');expect(element('team-planReviewer-models').textContent).not.toContain('obsolete-planning-model');
  reply(current,'current-planning-model');expect(element('team-planReviewer-models').textContent).toContain('current-planning-model');
  change('team-planReviewer-model','current-planning-model');change('team-planReviewer-effort','high');element('team-save').click();
  expect(messages.findLast(x=>x.type==='team_save')).toMatchObject({settings:{planReviewer:{tool:'claude',model:'current-planning-model',effort:'high'},tools:{claude:'C:/new-claude.exe'}}});
 });
 it('clears planning model and effort when switching its tool',async()=>{
  const {element,deliver,change,state}=await setup();element('tab-team').click();
  const saved=state();saved.config.settings.planReviewer={tool:'claude',model:'saved-planning-model',effort:'high',instructions:'只读审查方案'};deliver(saved);
  expect(element('team-planReviewer-tool')).not.toBeNull();change('team-planReviewer-tool','grok');
  expect((element('team-planReviewer-model') as HTMLInputElement).value).toBe('');
  expect((element('team-planReviewer-effort') as HTMLSelectElement).value).toBe('');
 });
 it('protects an unsaved planning draft and its revision during external configuration updates',async()=>{
  const {messages,element,deliver,change,state}=await setup();element('tab-team').click();deliver(state());
  expect(element('team-planReviewer-tool')).not.toBeNull();change('team-planReviewer-tool','claude');change('team-planReviewer-model','planning-draft');change('team-planReviewer-instructions','我的规划意见');
  const updated=state(2);updated.config.settings.planReviewer={tool:'grok',model:'external-model',effort:'low',instructions:'external'};deliver(updated);
  expect((element('team-planReviewer-model') as HTMLInputElement).value).toBe('planning-draft');
  expect((element('team-planReviewer-instructions') as HTMLTextAreaElement).value).toBe('我的规划意见');
  expect(element('team-notice').textContent).toContain('已保留你的草稿');
  element('team-save').click();expect(messages.findLast(x=>x.type==='team_save')).toMatchObject({expectedRevision:1,settings:{planReviewer:{tool:'claude',model:'planning-draft',instructions:'我的规划意见'}}});
 });
 it('labels planning review, execution and code review separately in task status',async()=>{
  const {element,deliver,state}=await setup();element('tab-team').click();
  deliver({...state(),tasks:[{id:'planning-task',goal:'Review the plan',state:'active',reason:'',run:{id:'planning-run',role:'planReviewer',tool:'claude',state:'succeeded',model:'plan-model',actualModel:null,effort:null,result:''}},{id:'execution-task',goal:'Implement the plan',state:'active',reason:'',run:{id:'execution-run',role:'executor',tool:'codex',state:'running',model:'execution-model',actualModel:null,effort:null,result:''}},{id:'review-task',goal:'Review the code',state:'active',reason:'',run:{id:'review-run',role:'reviewer',tool:'grok',state:'queued',model:'review-model',actualModel:null,effort:null,result:''}}]});
  const tasks=element('team-tasks').querySelectorAll('.team-task');
  expect(tasks[0]?.querySelector('p.hint')?.textContent).toMatch(/^规划互审 · claude/);
  expect(tasks[1]?.querySelector('p.hint')?.textContent).toMatch(/^执行 · codex/);
  expect(tasks[2]?.querySelector('p.hint')?.textContent).toMatch(/^代码审查 · grok/);
 });
 it('defaults a new project to unlimited execution and persists that choice',async()=>{
  const {messages,element,deliver,change,state}=await setup();element('tab-team').click();
  deliver({...state(),config:null});change('team-executor-tool','grok');element('team-save').click();
  expect(messages.findLast(x=>x.type==='team_save')).toMatchObject({settings:{limits:{runMinutes:0,taskMinutes:0}}});
 });
 it('refreshes cached Grok models and saves 4.7 high without accepting an obsolete reply',async()=>{
  const {messages,element,deliver,change,state}=await setup();element('tab-team').click();
  const saved=state();saved.config.settings.executor={tool:'grok',model:'grok-4.6',effort:'high',instructions:'implement'};deliver(saved);
  const reply=(requestId:unknown,ids:string[])=>deliver({type:'team_capabilities',requestId,tool:'grok',capabilities:{models:ids.map(id=>({id,efforts:['high','medium','low']})),detail:'live ACP'}});
  const first=messages.findLast(x=>x.type==='team_capabilities')!;reply(first.requestId,['grok-4.6','grok-4.5']);
  const modelIds=()=>Array.from(element('team-executor-models').children).map(x=>x.getAttribute('value'));
  expect(modelIds()).toEqual(['grok-4.6','grok-4.5']);
  element('team-refresh').click();deliver(saved);
  const pending=messages.findLast(x=>x.type==='team_capabilities')!;expect(pending.requestId).not.toBe(first.requestId);
  element('team-refresh').click();deliver(saved);
  const current=messages.findLast(x=>x.type==='team_capabilities')!;expect(current.requestId).not.toBe(pending.requestId);
  reply(current.requestId,['grok-4.7','grok-4.6','grok-4.5']);reply(pending.requestId,['grok-4.6','grok-4.5']);
  expect(modelIds()).toContain('grok-4.7');
  change('team-executor-model','grok-4.7');change('team-executor-effort','high');element('team-save').click();
  expect(messages.findLast(x=>x.type==='team_save')).toMatchObject({settings:{executor:{tool:'grok',model:'grok-4.7',effort:'high'}}});
 });
 it('does not initialize collaboration when only viewing the account page',async()=>{
  const {messages,element}=await setup();expect(messages.some(x=>x.type==='team_ready')).toBe(false);
  element('tab-team').click();expect(messages.some(x=>x.type==='team_ready')).toBe(true);
 });
 it('clears model/effort when changing vendors and sends the chosen roles without starting a task',async()=>{
  const {messages,element,deliver,change,state}=await setup();element('tab-team').click();deliver(state());
  change('team-executor-tool','grok');expect((element('team-executor-model') as HTMLInputElement).value).toBe('');expect((element('team-executor-effort') as HTMLSelectElement).value).toBe('');
  change('team-executor-model','grok-4.7');element('team-save').click();
  const sent=messages.findLast(x=>x.type==='team_save');expect(sent).toMatchObject({root:'C:/project',expectedRevision:1,settings:{executor:{tool:'grok',model:'grok-4.7',effort:null},reviewer:null}});
  expect(messages.some(x=>x.type==='create_task'||x.type==='run_role')).toBe(false);
 });
 it('keeps a dirty draft on external config updates without silently advancing its revision',async()=>{
  const {messages,element,deliver,change,state}=await setup();element('tab-team').click();deliver(state());
  change('team-executor-model','user-draft');deliver(state(2));expect((element('team-executor-model') as HTMLInputElement).value).toBe('user-draft');
  element('team-save').click();expect(messages.findLast(x=>x.type==='team_save')).toMatchObject({expectedRevision:1});
 });
 it('renders model metadata as text and ignores old capability replies',async()=>{
  const {window,messages,element,deliver,change,state}=await setup();element('tab-team').click();deliver(state());
  const previous=messages.findLast(x=>x.type==='team_capabilities');change('team-executor-tool','grok');
  deliver({type:'team_capabilities',requestId:previous?.requestId,tool:'codex',capabilities:{models:[{id:'<img src=x onerror=bad()>',efforts:['ultra']}],detail:'old'}});
  expect(window.document.querySelector('img')).toBeNull();expect(element('team-executor-effort').textContent).not.toContain('ultra');
 });
});

describe('planning reviewer configuration boundary',()=>{
 it('checks a selected planning tool before saving configuration',async()=>{
  const root=await mkdtemp(join(tmpdir(),'helper-plan-panel-')),directory=join(root,'private');
  const host=await startAgentHost({directory,build:'test'}),client=new AgentClient(directory,process.execPath,'unused','test');
  try{
   const panel=new AgentPanel(client,{selectedRoot:root,roots:()=>[{root,label:'project'}],paths:async()=>({node:process.execPath,codex:process.execPath,claude:process.execPath,grok:process.execPath}),templatePath:resolve('media/codex-team/SKILL.md'),register:async()=>false});
   const settings={enabled:false,planReviewer:{tool:'claude',model:'planning-model',effort:'high',instructions:'只读审查方案'},executor:null,reviewer:null,tools:{codex:process.execPath,claude:null as string|null,grok:null},limits:{reworks:2,runMinutes:0,taskMinutes:0}};
   for(const {command,error} of [{command:null,error:/请先选择 claude 原生工具路径/},{command:'claude --model planning-model',error:/原生可执行文件的绝对路径/},{command:join(root,'missing.exe'),error:/ENOENT/}]){
    settings.tools.claude=command;
    await expect(panel.handle({type:'team_save',root,settings,expectedRevision:0})).rejects.toThrow(error);
    expect(await client.getProjectConfig(root)).toBeNull();
   }
   settings.tools.claude=process.execPath;
   await expect(panel.handle({type:'team_save',root,settings,expectedRevision:0})).resolves.toMatchObject({type:'team_saved',config:{settings:{planReviewer:{tool:'claude',model:'planning-model',effort:'high',instructions:'只读审查方案'}}}});
  }finally{client.dispose();await host.close();await rm(root,{recursive:true,force:true});}
 });
});
