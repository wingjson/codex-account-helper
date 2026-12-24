import { afterEach, describe, expect, it } from 'vitest';
import { Window } from 'happy-dom';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { AgentPanel, teamMarkup } from '../src/agents/panel';
import { AgentClient } from '../src/agents/client';
import { claudeModels } from '../src/agents/adapters/claudeModels';
import { startAgentHost } from '../src/agents/host';
import type { RoleBinding } from '../src/agents/contracts';
const windows:Window[]=[];
afterEach(async()=>{for(const window of windows.splice(0)){await window.happyDOM.abort();window.close();}});
async function setup(){
 const window=new Window();windows.push(window);const messages:Record<string,unknown>[]=[];
 window.document.body.dataset.pane='accounts';
 window.document.body.innerHTML='<button id="tab-accounts"></button><button id="tab-team"></button><div id="accounts-pane"></div>'+teamMarkup()+['import','export','refresh','refresh-login','recover','antigravity-capture','antigravity-add','antigravity-refresh','antigravity-membership','autoSwitchEnabled','autoResumeEnabled','hourlyThreshold','weeklyThreshold','refreshMinutes','currentRefreshSeconds'].map(id=>`<input id="${id}">`).join('');
 Object.assign(window,{acquireVsCodeApi:()=>({postMessage:(value:Record<string,unknown>)=>messages.push(value)})});
 window.eval(await readFile('media/panel.js','utf8')+'\n'+await readFile('media/team.js','utf8'));
 const element=(id:string)=>window.document.getElementById(id)!;
 const deliver=(data:unknown)=>window.dispatchEvent(new window.MessageEvent('message',{data}));
 const change=(id:string,value:string)=>{Object.assign(element(id),{value});element(id).dispatchEvent(new window.Event('change',{bubbles:true}));};
 const state=(revision=1)=>({type:'team_state',roots:[{root:'C:/project',label:'project'}],root:'C:/project',paths:{node:'C:/node.exe',codex:'C:/codex.exe',claude:'C:/claude.exe',grok:'C:/grok.exe'},config:{revision,settings:{enabled:true,executor:{tool:'codex',model:'gpt-6.1-sol',effort:'ultra',instructions:'implement'},planReviewer:null as RoleBinding|null,reviewer:null as RoleBinding|null,tools:{codex:'C:/codex.exe',claude:'C:/claude.exe',grok:'C:/grok.exe'},limits:{reworks:2,runMinutes:30,taskMinutes:90}}},tasks:[],message:'loaded'});
 return {window,messages,element,deliver,change,state};
}
describe('real collaboration form script',()=>{
 it('saves a larger limit, toggles unlimited reworks independently and restores the saved number',async()=>{
  const {element,deliver,state,messages}=await setup();
  element('tab-team').click();deliver(state());
  const input=element('team-reworks') as HTMLInputElement;
  const unlimited=element('team-unlimited-reworks') as HTMLInputElement;
  expect(input.hasAttribute('max')).toBe(false);
  expect(unlimited.checked).toBe(false);
  for(const invalid of ['', '-1', '2.5', '9007199254740992']){
   input.value=invalid;element('team-save').click();
   expect(messages.some(m=>m.type==='team_save')).toBe(false);
   expect(element('team-notice').textContent).toContain('返工');
  }
  input.value='12';unlimited.click();
  expect(input.disabled).toBe(true);
  expect(element('team-draft').textContent).toContain('未保存');
  element('team-save').click();
  const limits={reworks:12,unlimitedReworks:true,runMinutes:30,taskMinutes:90};
  expect(messages.findLast(m=>m.type==='team_save')).toMatchObject({settings:{limits}});
  const saved=state(2);Object.assign(saved.config.settings,{limits});
  deliver({...saved,type:'team_saved'});
  expect(unlimited.checked).toBe(true);expect(input.disabled).toBe(true);
  unlimited.click();expect(input.disabled).toBe(false);expect(input.value).toBe('12');
  element('team-save').click();
  expect(messages.findLast(m=>m.type==='team_save')?.settings).toMatchObject({limits:{reworks:12,runMinutes:30,taskMinutes:90}});
  expect(messages.findLast(m=>m.type==='team_save')?.settings).not.toMatchObject({limits:{unlimitedReworks:true}});
 });
 it('keeps zero reworks distinct from unlimited after changing projects',async()=>{
  const {element,deliver,state,messages}=await setup();
  element('tab-team').click();
  const saved=state();Object.assign(saved.config.settings.limits,{unlimitedReworks:true});deliver(saved);
  const other=state();other.root='C:/other';other.config.settings.limits.reworks=0;deliver(other);
  expect((element('team-unlimited-reworks') as HTMLInputElement).checked).toBe(false);
  expect((element('team-reworks') as HTMLInputElement).disabled).toBe(false);
  element('team-save').click();
  expect(messages.findLast(m=>m.type==='team_save')).toMatchObject({settings:{limits:{reworks:0}}});
 });
 it('restores and saves any coordinator together with a Codex or Antigravity Cage editor',async()=>{
  const {messages,element,deliver,change,state}=await setup();element('tab-team').click();
  const saved=state();Object.assign(saved.paths,{antigravity:'C:/native/agy.exe','claude-cage':'C:/native/cage.exe'});
  Object.assign(saved.config.settings,{coordinator:{tool:'grok',model:'grok-4.7',effort:'high',instructions:'负责方案与验收'},cageEditor:{tool:'antigravity',model:'neon',effort:'high',instructions:''}});
  deliver(saved);
  const coordinator=element('team-coordinator-tool') as HTMLSelectElement;
  expect(Array.from(coordinator.options).map(option=>option.value)).toEqual(['','codex','grok','antigravity','claude','claude-cage']);
  expect(coordinator.value).toBe('grok');
  expect(Array.from((element('team-cageEditor-tool') as HTMLSelectElement).options).map(option=>option.value)).toEqual(['','codex','antigravity']);
  const probe=messages.find(x=>x.type==='team_capabilities'&&x.tool==='antigravity')!;
  deliver({type:'team_capabilities',requestId:probe.requestId,capabilities:{models:[{id:'claude-opus-fixture',efforts:['high']},{id:'neon',efforts:['high']}],detail:'fixture'}});
  expect(Array.from((element('team-cageEditor-models') as HTMLSelectElement).options).map(option=>option.value)).toEqual(['','claude-opus-fixture','neon']);
  change('team-coordinator-tool','claude-cage');element('team-save').click();
  expect(messages.findLast(x=>x.type==='team_save')).toMatchObject({settings:{coordinator:{tool:'claude-cage',model:null},cageEditor:{tool:'antigravity',model:'neon',effort:'high'},executor:{tool:'codex',model:'gpt-6.1-sol'}}});
 });

 it('saves a separate script executor while keeping the selected coding model',async()=>{
  const {messages,element,deliver,change,state}=await setup();
  element('tab-team').click();
  const saved=state();
  Object.assign(saved.paths,{grok:'C:/native/grok.exe'});
  deliver(saved);
  const selector=element('team-scriptExecutor-tool') as HTMLSelectElement;
  expect(Array.from(selector.options, option=>option.value)).toEqual(['','codex','grok','antigravity','claude']);
  change('team-scriptExecutor-tool','grok');
  change('team-scriptExecutor-model','grok-fixture');
  element('team-save').click();
  expect(messages.findLast(message=>message.type==='team_save')).toMatchObject({settings:{
   executor:{tool:'codex',model:'gpt-6.1-sol'},scriptExecutor:{tool:'grok',model:'grok-fixture'}
  }});
 });
 it('offers all native models and allows the tool default for the Antigravity Cage editor',async()=>{
  const {messages,element,deliver,change,state}=await setup();element('tab-team').click();
  const saved=state();Object.assign(saved.paths,{antigravity:'C:/native/agy.exe'});deliver(saved);
  change('team-cageEditor-tool','antigravity');
  const probe=messages.findLast(message=>message.type==='team_capabilities'&&message.tool==='antigravity')!;
  expect((element('team-cageEditor-model') as HTMLInputElement).value).toBe('');
  deliver({type:'team_capabilities',requestId:probe.requestId,capabilities:{defaultModel:'gemini-4-neon',models:[
    {id:'gemini-4-carbon',efforts:['high']},{id:'gemini-4-neon',efforts:['medium','high']},{id:'gemini-pro-orchestrator-neon',efforts:[]},
  ]}});
  const options=element('team-cageEditor-models') as HTMLSelectElement;
  expect(Array.from(options.options, option=>option.value)).toEqual(['','gemini-4-carbon','gemini-4-neon','gemini-pro-orchestrator-neon']);
  element('team-save').click();
  expect(messages.findLast(x=>x.type==='team_save')).toMatchObject({settings:{cageEditor:{tool:'antigravity',model:null,effort:null}}});
  deliver({...saved,type:'team_saved',config:{...saved.config,revision:2,settings:{...saved.config.settings,cageEditor:{tool:'antigravity',model:null,effort:null,instructions:''}}}});
  change('team-cageEditor-models','gemini-4-carbon');
  change('team-cageEditor-effort','high');
  element('team-save').click();
  expect(messages.findLast(x=>x.type==='team_save')).toMatchObject({settings:{coordinator:null,cageEditor:{tool:'antigravity',model:'gemini-4-carbon',effort:'high'}}});
 });

 it('matches an Antigravity reviewer to its native high effort after loading or retrying',async()=>{
  const {messages,element,deliver,state}=await setup();element('tab-team').click();
  const saved=state();Object.assign(saved.paths,{antigravity:'C:/native/agy.exe'});
  saved.config.settings.reviewer={tool:'antigravity',model:'gemini-4-neon-high',effort:'high',instructions:''};
  deliver(saved);
  const effort=element('team-reviewer-effort') as HTMLSelectElement;
  const probe=()=>messages.findLast(message=>message.type==='team_capabilities'&&message.tool==='antigravity')!.requestId;
  expect(effort.textContent).toContain('正在读取等级');
  deliver({type:'team_capabilities',requestId:probe(),error:'fixture failure'});
  expect(effort.textContent).toContain('读取失败');
  element('team-refresh').click();deliver(saved);
  deliver({type:'team_capabilities',requestId:probe(),capabilities:{defaultModel:'gemini-4-neon',models:[{id:'gemini-4-neon',efforts:['medium','high']}]}});
  expect(effort.value).toBe('high');expect(effort.selectedOptions[0]?.textContent).toBe('high · 高');
  expect(effort.selectedOptions[0]?.disabled).toBe(false);
  element('team-save').click();
  expect(messages.findLast(message=>message.type==='team_save')).toMatchObject({settings:{reviewer:{model:'gemini-4-neon',effort:'high'}}});
 });

 it('lets the user switch from saved Antigravity Opus to Neon in the full list', async () => {
   const {messages,element,deliver,change,state}=await setup();element('tab-team').click();
   const saved=state();
   Object.assign(saved.paths,{antigravity:'C:/native/agy.exe'});
   saved.config.settings.planReviewer={tool:'antigravity',model:'claude-opus-fixture',effort:'high',instructions:''};
   deliver(saved);
   const probe=messages.find(x=>x.type==='team_capabilities'&&x.tool==='antigravity')!;
   deliver({type:'team_capabilities',requestId:probe.requestId,capabilities:{models:[
     {id:'claude-opus-fixture',efforts:['high']},{id:'neon',efforts:['medium']},
   ],detail:'fixture'}});
   element('team-save').click();
   deliver({...saved,type:'team_saved',config:{...saved.config,revision:2}});
   expect((element('team-planReviewer-model') as HTMLInputElement).value).toBe('claude-opus-fixture');
   const choices=element('team-planReviewer-models') as HTMLSelectElement;
   expect(Array.from(choices.options).map(option=>option.value)).toEqual(['','claude-opus-fixture','neon']);
   change('team-planReviewer-models','neon');
   expect((element('team-planReviewer-model') as HTMLInputElement).value).toBe('neon');
   expect((element('team-planReviewer-effort') as HTMLSelectElement).value).toBe('');
   change('team-planReviewer-effort','medium');
   change('team-planReviewer2-tool','claude-cage');
   element('team-save').click();
   expect(messages.findLast(x=>x.type==='team_save')).toMatchObject({expectedRevision:2,settings:{
     planReviewer:{tool:'antigravity',model:'neon',effort:'medium'},planReviewer2:{tool:'claude-cage',model:null},
   }});
 });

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
  expect(element('team-planReviewer-capability').textContent).toContain('总负责人自行规划');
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
  expect(tasks[0]?.querySelector('p.hint')?.textContent).toMatch(/^规划互审一 · claude/);
  expect(tasks[1]?.querySelector('p.hint')?.textContent).toMatch(/^执行 · codex/);
  expect(tasks[2]?.querySelector('p.hint')?.textContent).toMatch(/^審查者一 · grok/);
 });
 it.each([['claude','Opus'],['claude','Sonnet'],['claude-cage','Opus'],['claude-cage','Sonnet']])('lets %s pin %s 5.6 and preserves the original alias on load',async (tool,family)=>{
  const {messages,element,deliver,change,state}=await setup();element('tab-team').click();
  const saved=state();
  Object.assign(saved.paths,{'claude-cage':'C:/fixture/cage.exe'});
  Object.assign(saved.config.settings,{planReviewer2:{tool,model:'opus',effort:'medium',instructions:''}});
  deliver(saved);
  const probe=messages.find(x=>x.type==='team_capabilities'&&x.tool===tool)!;
  const levels=['low','medium','high','xhigh','max'];
  deliver({type:'team_capabilities',requestId:probe.requestId,capabilities:{
   models:claudeModels(levels),cliEfforts:levels,detail:'fixture',
  }});
  const input=element('team-planReviewer2-model') as HTMLInputElement;
  expect(input.value).toBe('opus');
  const list=element('team-planReviewer2-models');
  const model='claude-'+family.toLowerCase()+'-5-6';
  expect(list.querySelector('option[value="'+model+'"]')?.textContent).toBe('Claude '+family+' 5.6');
  expect(list.querySelector('option[value="claude-haiku-4-5-20251001"]')?.textContent).toBe('Claude Haiku 4.5');
  expect(list.querySelector('option[value="claude-fable-5"]')?.textContent).toBe('Claude Fable 5');
  const efforts=()=>Array.from((element('team-planReviewer2-effort') as HTMLSelectElement).options).map(option=>option.value);
  change('team-planReviewer2-models','claude-opus-4-6');
  expect(efforts()).toEqual(['','low','medium','high','max']);
  change('team-planReviewer2-models',model);
  expect(input.value).toBe(model);
  expect(efforts()).toEqual(['',...levels]);
  element('team-save').click();
  expect(messages.findLast(x=>x.type==='team_save')).toMatchObject({settings:{planReviewer2:{tool,model,effort:'medium'}}});
 });
 it('lets the second reviewer choose Cage independently of local Claude',async()=>{
  const {messages,element,deliver,change,state}=await setup();element('tab-team').click();deliver(state());
  change('team-executor-tool','grok');
  change('team-reviewer-tool','claude');
  change('team-path-claude-cage','C:/fixture/cage.exe');
  change('team-reviewer2-tool','claude-cage');
  expect((element('team-executor-tool') as HTMLSelectElement).querySelector('[value="claude-cage"]')).toBeNull();
  element('team-save').click();
  expect(messages.findLast(x=>x.type==='team_save')).toMatchObject({settings:{reviewer:{tool:'claude'},reviewer2:{tool:'claude-cage'},tools:{'claude-cage':'C:/fixture/cage.exe'}}});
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
  const modelIds=()=>Array.from(element('team-executor-models').children).map(x=>x.getAttribute('value')).filter(Boolean);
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
 it("refreshes Grok on reopening and drops unsupported effort when switching models", async () => {
  const {messages,element,deliver,change,state}=await setup();element("tab-team").click();
  const saved=state();saved.config.settings.executor={tool:"grok",model:"",effort:"",instructions:""};deliver(saved);
  const first=messages.findLast(x=>x.type==="team_capabilities")!;
  const reply=(requestId:unknown, models:{id:string,efforts:string[]}[],defaultModel?:string)=>deliver({type:"team_capabilities",requestId,tool:"grok",capabilities:{models,defaultModel}});
  reply(first.requestId,[{id:"grok-4.6",efforts:["low","high","xhigh"]}]);
  const effort=element("team-executor-effort") as HTMLSelectElement;
  expect(Array.from(effort.options).map(o=>o.value)).toEqual([""]);
  element("tab-accounts").click();element("tab-team").click();deliver(saved);
  const refreshed=messages.findLast(x=>x.type==="team_capabilities")!;expect(refreshed.requestId).not.toBe(first.requestId);
  reply(refreshed.requestId,[{id:"grok-4.7",efforts:["low","medium","high","xhigh"]},{id:"grok-4.5",efforts:["low","medium","high"]}],"grok-4.7");
  expect(Array.from(effort.options).map(o=>o.value)).toContain("xhigh");
  change("team-executor-model","grok-4.7");change("team-executor-effort","xhigh");
  change("team-executor-model","grok-4.5");
  expect(effort.value).toBe("");expect(Array.from(effort.options).map(o=>o.value)).not.toContain("xhigh");
  change("team-executor-effort","high");element("team-save").click();
  expect(messages.findLast(x=>x.type==="team_save")).toMatchObject({settings:{executor:{model:"grok-4.5",effort:"high"}}});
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
