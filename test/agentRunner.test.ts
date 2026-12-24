import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir, homedir } from 'node:os';
import { AgentStore } from '../src/agents/store';
import { AgentRunner } from '../src/agents/runner';
import { GrokAdapter } from '../src/agents/adapters/grok';
import { UnconfirmedStopError } from '../src/agents/adapters/process';
import { spawn } from 'node:child_process';
import { captureSnapshot } from '../src/agents/artifacts';
import type { WorkerAdapter, WorkerResult, Finding } from '../src/agents/contracts';
const roots:string[]=[];
async function setup(options:{findings?:Finding[];reviewSequence?:Finding[][];sameArtifact?:boolean;hold?:boolean;reworks?:number;runMinutes?:number;taskMinutes?:number;clock?:()=>number;largeEvent?:boolean;stopFails?:boolean;reconcile?:(runId:string,required:boolean)=>Promise<void>}={}){
 const base=await mkdtemp(join(tmpdir(),'helper-agent-runner-'));roots.push(base);const root=join(base,'project');await mkdir(root);
 await writeFile(join(root,'work.txt'),'user-existing-change');
 const store=new AgentStore(join(base,'private'));
 const config=await store.saveProjectConfig(root,{enabled:true,executor:{tool:'grok',model:null,effort:null,instructions:''},reviewer:{tool:'codex',model:'gpt-6.1-sol',effort:'high',instructions:''},tools:{codex:process.execPath,claude:null,grok:process.execPath},limits:{reworks:options.reworks??2,runMinutes:options.runMinutes??30,taskMinutes:options.taskMinutes??90}},0);
 let count=0,reviewCount=0;let release:(result:WorkerResult)=>void=()=>{};
 const adapter:WorkerAdapter={async probe(p){return {tool:'grok',command:p.command,available:true,detail:'fixture',models:[],reviewSupported:true};},async start(req,emit){
   const number=++count;emit({kind:'session',text:`session-${number}`,time:Date.now()});
   if(options.largeEvent)emit({kind:'text',text:'文'.repeat(50000),time:Date.now()});
   const done=new Promise<WorkerResult>(resolve=>{release=resolve;if(!options.hold){if(req.run.role==='executor')writeFile(join(root,'work.txt'),options.sameArtifact?'unchanged-artifact':`new-${number}`).then(()=>resolve({state:'succeeded',text:'implemented',reason:''}));else resolve({state:'succeeded',text:JSON.stringify({findings:options.reviewSequence?.[reviewCount++]??options.findings??[]}),reason:''});}});
   return {pid:process.pid,done,async cancel(){if(options.stopFails)return false;release({state:'cancelled',text:'',reason:'cancelled'});return true;}};
 }};
 const runner=new AgentRunner(store,{grok:adapter,codex:adapter,claude:adapter},options.clock??Date.now,options.reconcile);await runner.initialize();
 const task=await runner.createTask({root,goal:'Implement requested behavior',scope:['work.txt'],criteria:[{id:'C1',description:'behavior works'}]});
 return {root,base,store,config,runner,task,release:(value:WorkerResult)=>release(value)};
}
async function finished(runner:AgentRunner,taskId:string,runId:string){
 let cursor=0;
 for(let n=0;n<30;n++){const page=await runner.getRun(taskId,runId,cursor,1000);cursor=page.cursor;if(!['queued','running'].includes(page.run.state))return page.run;}
 throw Error('fixture did not finish');
}
afterEach(async()=>{for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});});
describe('owned collaboration tasks',()=>{
 it.each(['unknown','tool','unmarked'])('never exempts an unverified executor failure (%s)',async situation=>{
   const {store,task}=await setup({reworks:0});
   const adapter:WorkerAdapter={
     async probe(){throw new Error('unused');},
     async start(request,emit){
       if(situation!=='unmarked')request.onPhase?.('preparing');
       if(situation==='unknown')throw new UnconfirmedStopError('unverified worker');
       if(situation==='tool')emit({kind:'tool',text:'edit',time:Date.now()});
       throw new Error('Authentication required');
     },
   };
   const runner=new AgentRunner(store,{grok:adapter,codex:adapter,claude:adapter,antigravity:adapter,'claude-cage':adapter});
   await runner.initialize();
   const step={taskId:task.id,role:'executor' as const,stepKey:'first',prompt:'implement',expectedRevision:1};
   const run=await runner.runRole(step);
   const failed=await finished(runner,task.id,run.id);
   expect(failed.state).toBe(situation==='unknown'?'unknown':'failed');
   expect(failed.executionNotStarted).toBeUndefined();
   await expect(runner.runRole({...step,stepKey:'repeat'})).rejects.toThrow(situation==='unknown'?'结果未知':'返工上限');
 });
 it.each(['setup','prompt'])('charges Grok authentication failure only after submission (%s)',async stage=>{
   const {store,task}=await setup({reworks:0});
   const worker=join(process.cwd(),'test/fixtures/agents/fake-worker.cjs');
   const adapter=(args:string[])=>new GrokAdapter((_command,_args,opts)=>spawn(process.execPath,[worker,'grok',...args],{...opts,stdio:'pipe'}));
   const createRunner=(grok:WorkerAdapter)=>new AgentRunner(store,{grok,codex:grok,claude:grok,antigravity:grok,'claude-cage':grok});
   const first=createRunner(adapter(['--auth-'+stage]));
   await first.initialize();
   const step={taskId:task.id,role:'executor' as const,stepKey:'first',prompt:'implement',expectedRevision:1};
   const run=await first.runRole(step);
   const failed=await finished(first,task.id,run.id);
   expect(failed.reason).toContain('Authentication required');
   expect(failed.executionNotStarted).toBe(stage==='setup'?true:undefined);
   const restarted=createRunner(adapter([]));
   await restarted.initialize();
   expect((await restarted.runRole(step)).id).toBe(run.id);
   if(stage==='setup'){
     const real=await restarted.runRole({...step,stepKey:'resubmit'});
     expect((await finished(restarted,task.id,real.id)).state).toBe('succeeded');
   }
   await expect(restarted.runRole({...step,stepKey:'over-limit'})).rejects.toThrow('返工上限');
 });
 it('uses the separately saved script model and returns its output without replacing the executor', async () => {
   const { runner, task, store, root, config, release } = await setup({hold:true});
   const step = {taskId:task.id, stepKey:'script', role:'scriptExecutor' as const, prompt:'Run the project smoke test', scriptCommand:'npm test', expectedRevision:config.revision};
   await expect(runner.runRole(step)).rejects.toThrow('尚未配置');
   const binding = {tool:'claude' as const, model:'sonnet', effort:null, instructions:''};
   const saved = await store.saveProjectConfig(root, {...config.settings, scriptExecutor:binding, tools:{...config.settings.tools, claude:process.execPath}}, config.revision);
   const run = await runner.runRole({...step, expectedRevision:saved.revision});
   expect(run.binding).toEqual(binding);
   await runner.getRun(task.id, run.id);
   release({state:'succeeded',text:'exit 0: smoke test passed',reason:''});
   expect(await finished(runner,task.id,run.id)).toMatchObject({state:'succeeded',result:'exit 0: smoke test passed',artifactId:null});
   expect((await store.getProjectConfig(root))?.settings.executor).toEqual(config.settings.executor);
 });
 it('keeps an unlimited worker running beyond two hours and permits its subsequent review',async()=>{
  let now=Date.now();const {runner,task,release}=await setup({hold:true,runMinutes:0,taskMinutes:0,clock:()=>now});
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});
  try {
   const run=await runner.runRole({taskId:task.id,stepKey:'long-execute',role:'executor',prompt:'implement',expectedRevision:1});
   await runner.getRun(task.id,run.id);await vi.advanceTimersByTimeAsync(2*60*60*1000);now+=2*60*60*1000;
   expect((await runner.getRun(task.id,run.id)).run.state).toBe('running');
   vi.useRealTimers();release({state:'succeeded',text:'implemented',reason:''});await finished(runner,task.id,run.id);
   const review=await runner.runRole({taskId:task.id,stepKey:'review-after-long-execute',role:'reviewer',afterRunId:run.id,prompt:'review',expectedRevision:1});
   expect((await runner.getRun(task.id,review.id)).run.state).toBe('running');
  } finally {vi.useRealTimers();await runner.cancelTask(task.id);}
 });
 it.each([{runMinutes:1,taskMinutes:0},{runMinutes:0,taskMinutes:1}])('honors an explicitly selected positive time limit %j',async limits=>{
  const {runner,task}=await setup({hold:true,...limits});vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});
  try {
   const run=await runner.runRole({taskId:task.id,stepKey:'limited-execute',role:'executor',prompt:'implement',expectedRevision:1});
   await runner.getRun(task.id,run.id);await vi.advanceTimersByTimeAsync(60000);vi.useRealTimers();
   expect(await finished(runner,task.id,run.id)).toMatchObject({state:'failed',reason:'运行时间达到上限。'});
  } finally {vi.useRealTimers();await runner.cancelTask(task.id);}
 });
 it('finishes execute-review-rework-review with explicit same-tool session handoff and acceptance',async()=>{
  const issue={criterionId:'C1',severity:'blocking' as const,description:'behavior missing',evidence:'work.txt does not satisfy C1'};
  const {runner,task}=await setup({reviewSequence:[[issue],[]]});
  const first=await runner.runRole({taskId:task.id,stepKey:'execute',role:'executor',prompt:'implement',expectedRevision:1});const done=await finished(runner,task.id,first.id);
  const review=await runner.runRole({taskId:task.id,stepKey:'review',role:'reviewer',afterRunId:first.id,prompt:'check C1',expectedRevision:1});expect((await finished(runner,task.id,review.id)).findings).toEqual([issue]);
  const rework=await runner.runRole({taskId:task.id,stepKey:'rework',role:'executor',resumeRunId:first.id,prompt:'fix evidenced C1 defect',expectedRevision:1});await finished(runner,task.id,rework.id);expect(done.sessionId).toBeTruthy();expect(rework.resumeRunId).toBe(first.id);
  const final=await runner.runRole({taskId:task.id,stepKey:'final-review',role:'reviewer',afterRunId:rework.id,prompt:'check fixed C1 only',expectedRevision:1});await finished(runner,task.id,final.id);
  expect((await runner.closeTask({taskId:task.id,status:'succeeded',evidence:[{criterionId:'C1',status:'passed',evidence:'fixed artifact independently reviewed; fixture passed'}]})).state).toBe('succeeded');
 });
 it('stops further dispatch when the same artifact has the same blocking findings twice',async()=>{
  const {runner,task}=await setup({sameArtifact:true,findings:[{criterionId:'C1',severity:'blocking',description:'unchanged defect',evidence:'same artifact'}]});
  for(let n=0;n<2;n++){const run=await runner.runRole({taskId:task.id,stepKey:`execute-${n}`,role:'executor',prompt:'implement',expectedRevision:1});await finished(runner,task.id,run.id);const review=await runner.runRole({taskId:task.id,stepKey:`review-${n}`,role:'reviewer',afterRunId:run.id,prompt:'review',expectedRevision:1});await finished(runner,task.id,review.id);}
  await expect(runner.runRole({taskId:task.id,stepKey:'third',role:'executor',prompt:'repeat again',expectedRevision:1})).rejects.toThrow(/相同|停止/);
 });
 it('reconciles only the original unknown worker identity and releases the project as incomplete',async()=>{
  const stopped:string[]=[];const {runner,task,store,release}=await setup({hold:true});const run=await runner.runRole({taskId:task.id,stepKey:'orphan',role:'executor',prompt:'implement',expectedRevision:1});await runner.getRun(task.id,run.id,0,1000);
  const next=new AgentRunner(store,{} as Record<'codex'|'grok'|'claude',WorkerAdapter>,Date.now,async id=>{stopped.push(id)});await next.initialize();
  expect((await next.reconcileUnknown(task.id,run.id)).state).toBe('incomplete');expect(stopped).toEqual([run.id]);
  expect((await next.getRun(task.id,run.id)).run.state).toBe('cancelled');
  expect((await next.createTask({root:task.project.root,goal:'next',scope:['work.txt'],criteria:[{id:'C2',description:'next behavior'}]})).state).toBe('active');
  release({state:'cancelled',text:'',reason:'fixture original host terminated'});await finished(runner,task.id,run.id);
 });
 it('keeps unknown occupancy when original-job reconciliation cannot be confirmed',async()=>{
  const {runner,task,store,release}=await setup({hold:true});const run=await runner.runRole({taskId:task.id,stepKey:'orphan',role:'executor',prompt:'implement',expectedRevision:1});await runner.getRun(task.id,run.id,0,1000);
  const next=new AgentRunner(store,{} as Record<'codex'|'grok'|'claude',WorkerAdapter>,Date.now,async()=>{throw new Error('job still active')});await next.initialize();
  await expect(next.reconcileUnknown(task.id,run.id)).rejects.toThrow('job still active');expect((await next.getRun(task.id,run.id)).run.state).toBe('unknown');
  release({state:'cancelled',text:'',reason:'fixture stopped'});await finished(runner,task.id,run.id);
 });
 it('serializes cancellation against a submission paused while reading its configuration',async()=>{
  const {runner,task,store}=await setup({hold:true});let unblock!:()=>void;let entered!:()=>void;
  const gate=new Promise<void>(resolve=>{unblock=resolve});const reading=new Promise<void>(resolve=>{entered=resolve});const original=store.getProjectConfig.bind(store);
  vi.spyOn(store,'getProjectConfig').mockImplementationOnce(async root=>{entered();await gate;return original(root)});
  const pending=runner.runRole({taskId:task.id,stepKey:'racing',role:'executor',prompt:'implement',expectedRevision:1});await reading;
  const cancelled=runner.cancelTask(task.id);unblock();const run=await pending;
  expect((await cancelled).state).toBe('cancelled');expect((await finished(runner,task.id,run.id)).state).toBe('cancelled');
  await expect(runner.runRole({taskId:task.id,stepKey:'after-cancel',role:'executor',prompt:'implement',expectedRevision:1})).rejects.toThrow(/结束/);
 });
 it('does not publish a ghost queued run when disk persistence fails',async()=>{
  const {runner,task,store}=await setup();vi.spyOn(store,'saveTask').mockRejectedValueOnce(new Error('disk full'));
  await expect(runner.runRole({taskId:task.id,stepKey:'save-failure',role:'executor',prompt:'implement',expectedRevision:1})).rejects.toThrow('disk full');
  expect((await runner.listTasks(task.project.root))[0].runs).toHaveLength(0);const cancelled=await runner.cancelTask(task.id);expect(cancelled.runs).toHaveLength(0);expect(cancelled.state).toBe('cancelled');
 });
 it('rejects oversized assembled handoff without corrupting the active task',async()=>{
  const {runner,task,store}=await setup();await runner.cancelTask(task.id);
  const large=await runner.createTask({root:task.project.root,goal:'g'.repeat(12000),scope:['work.txt'],criteria:Array.from({length:30},(_,i)=>({id:`C${i}`,description:'c'.repeat(2000)}))});
  await expect(runner.runRole({taskId:large.id,stepKey:'oversized',role:'executor',prompt:'implement',expectedRevision:1})).rejects.toThrow();
  expect((await store.task(large.id)).runs).toHaveLength(0);expect((await runner.cancelTask(large.id)).state).toBe('cancelled');
 });
 it('pages oversized worker events without losing text or exceeding the response budget',async()=>{
  const {runner,task}=await setup({largeEvent:true});const run=await runner.runRole({taskId:task.id,stepKey:'large',role:'executor',prompt:'implement',expectedRevision:1});await finished(runner,task.id,run.id);
  let cursor=0,text='';for(let n=0;n<20;n++){const page=await runner.getRun(task.id,run.id,cursor);expect(Buffer.byteLength(page.events.map(x=>x.text).join(''))).toBeLessThanOrEqual(65536);if(page.cursor===cursor)break;cursor=page.cursor;text+=page.events.filter(x=>x.kind==='text').map(x=>x.text).join('');}expect(text).toBe('文'.repeat(50000));
 });
 it('reports unknown rather than releasing a worker whose cancellation could not be verified',async()=>{
  const {runner,task,release}=await setup({hold:true,stopFails:true});const run=await runner.runRole({taskId:task.id,stepKey:'hold',role:'executor',prompt:'implement',expectedRevision:1});await runner.getRun(task.id,run.id,0,1000);
  await expect(runner.cancelTask(task.id)).rejects.toThrow(/停止|核实/);expect((await runner.getRun(task.id,run.id)).run.state).toBe('unknown');release({state:'unknown',text:'',reason:'not verified'});await finished(runner,task.id,run.id);
 });
 it('deduplicates repeated submission before performing a second write',async()=>{
  const {runner,task,root}=await setup();const input={taskId:task.id,stepKey:'execute-1',role:'executor' as const,prompt:'implement C1',expectedRevision:1};
  const [one,two]=await Promise.all([runner.runRole(input),runner.runRole(input)]);expect(one.id).toBe(two.id);await finished(runner,task.id,one.id);
  expect(await readFile(join(root,'work.txt'),'utf8')).toBe('new-1');
  await expect(runner.runRole({...input,prompt:'different write'})).rejects.toThrow(/冲突|重复/);
 });
 it('blocks a second active project task and never guesses another task from cwd',async()=>{
  const {runner,task,root}=await setup();await expect(runner.createTask({root,goal:'other',scope:['work.txt'],criteria:[{id:'C2',description:'other'}]})).rejects.toThrow(/任务/);
  await expect(runner.getRun(task.id,'00000000-0000-4000-8000-000000000000',0)).rejects.toThrow(/归属|不存在/);
 });
 it('keeps a running configuration snapshot and requires a fresh revision for the next call',async()=>{
  const {runner,task,store,config,root}=await setup({hold:true});
  const run=await runner.runRole({taskId:task.id,stepKey:'first',role:'executor',prompt:'implement',expectedRevision:1});
  await store.saveProjectConfig(root,{...config.settings,executor:{...config.settings.executor!,effort:'medium'}},1);
  const page=await runner.getRun(task.id,run.id,0);expect(page.run.binding.effort).toBeNull();
  await runner.cancelTask(task.id);await finished(runner,task.id,run.id);
 });
 it('does not review changed files as though they were the executor artifact',async()=>{
  const {runner,task,root}=await setup();const run=await runner.runRole({taskId:task.id,stepKey:'execute',role:'executor',prompt:'implement',expectedRevision:1});await finished(runner,task.id,run.id);
  await writeFile(join(root,'work.txt'),'manual edit after execution');
  await expect(runner.runRole({taskId:task.id,stepKey:'review',role:'reviewer',afterRunId:run.id,prompt:'review',expectedRevision:1})).rejects.toThrow(/产物|变化/);
 });
 it('does not permit another review of the same artifact under a new step name',async()=>{
  const {runner,task}=await setup();const run=await runner.runRole({taskId:task.id,stepKey:'execute',role:'executor',prompt:'implement',expectedRevision:1});await finished(runner,task.id,run.id);
  const review=await runner.runRole({taskId:task.id,stepKey:'review',role:'reviewer',afterRunId:run.id,prompt:'review C1',expectedRevision:1});await finished(runner,task.id,review.id);
  await expect(runner.runRole({taskId:task.id,stepKey:'repeat-review',role:'reviewer',afterRunId:run.id,prompt:'review again',expectedRevision:1})).rejects.toThrow(/审查/);
 });
 it('raises the cap on an existing task without resetting executions, time limits or idempotency',async()=>{
  const {runner,task,root,store,config}=await setup({reworks:0});
  const step={taskId:task.id,role:'executor' as const,prompt:'implement C1',expectedRevision:1};
  const first=await runner.runRole({...step,stepKey:'initial'});await finished(runner,task.id,first.id);
  await expect(runner.runRole({...step,stepKey:'blocked'})).rejects.toThrow('返工上限');
  const saved=await store.saveProjectConfig(root,{...config.settings,limits:{reworks:7,runMinutes:0,taskMinutes:0}},1);
  await expect(runner.runRole({...step,stepKey:'stale'})).rejects.toThrow('配置已变化');
  expect((await runner.runRole({...step,stepKey:'initial'})).id).toBe(first.id);
  for(let n=1;n<=7;n++){
   const run=await runner.runRole({...step,stepKey:`fix-${n}`,expectedRevision:saved.revision});
   expect((await finished(runner,task.id,run.id)).state).toBe('succeeded');
  }
  await expect(runner.runRole({...step,stepKey:'extra',expectedRevision:saved.revision})).rejects.toThrow('返工上限');
  const record=await store.task(task.id);
  expect(record.limits).toEqual({...task.limits,reworks:7});
  expect(record.runs).toHaveLength(8);
 });
 it('can lift and restore a limit without forgetting past work or reopening an accepted task',async()=>{
  const {runner,task,root,store,config}=await setup({reworks:0});
  const saved=await store.saveProjectConfig(root,{...config.settings,limits:{...task.limits,unlimitedReworks:true}},1);
  const step={taskId:task.id,role:'executor' as const,prompt:'implement C1',expectedRevision:saved.revision};
  let afterRunId='';
  for(let n=0;n<9;n++){
   const run=await runner.runRole({...step,stepKey:`execute-${n}`});
   expect((await finished(runner,task.id,run.id)).state).toBe('succeeded');afterRunId=run.id;
  }
  expect((await store.task(task.id)).limits.unlimitedReworks).toBe(true);
  const restored=await store.saveProjectConfig(root,config.settings,saved.revision);
  await expect(runner.runRole({...step,stepKey:'over',expectedRevision:restored.revision})).rejects.toThrow('返工上限');
  const review=await runner.runRole({...step,role:'reviewer',prompt:'check C1',afterRunId,stepKey:'review',expectedRevision:restored.revision});
  await finished(runner,task.id,review.id);
  const lifted=await store.saveProjectConfig(root,saved.settings,restored.revision);
  await runner.closeTask({taskId:task.id,status:'succeeded',evidence:[{criterionId:'C1',status:'passed',evidence:'current artifact reviewed'}]});
  await expect(runner.runRole({...step,stepKey:'again',expectedRevision:lifted.revision})).rejects.toThrow('已经结束');
 });
 it('keeps the original elapsed time cap when the rework count becomes unlimited',async()=>{
  let now=Date.now();
  const {runner,task,root,store,config,release}=await setup({clock:()=>now,hold:true,taskMinutes:1});
  const step={taskId:task.id,role:'executor' as const,prompt:'implement C1',expectedRevision:1};
  const first=await runner.runRole({...step,stepKey:'first'});await runner.getRun(task.id,first.id);
  const saved=await store.saveProjectConfig(root,{...config.settings,limits:{...task.limits,unlimitedReworks:true,taskMinutes:0}},1);
  now+=61000;release({state:'succeeded',text:'done',reason:''});await finished(runner,task.id,first.id);
  await expect(runner.runRole({...step,stepKey:'over-time',expectedRevision:saved.revision})).rejects.toThrow('累计时间上限');
 });
 it.each([
  {sameArtifact:true,sameIssue:true,stop:true},
  {sameArtifact:false,sameIssue:true,stop:false},
  {sameArtifact:true,sameIssue:false,stop:false},
 ])('stops only a repeated blocker on unchanged output even when unlimited %j',async({sameArtifact,sameIssue,stop})=>{
  const issue={criterionId:'C1',severity:'blocking' as const,description:'unhandled empty input',evidence:'work.txt'};
  const suggestion={...issue,severity:'suggestion' as const,description:'clarify usage'};
  const second={...issue,description:sameIssue?issue.description:'invalid error message',evidence:'work.txt line 3'};
  const {runner,task,root,store,config}=await setup({sameArtifact,reviewSequence:[[issue],[suggestion,second]]});
  const saved=await store.saveProjectConfig(root,{...config.settings,limits:{...task.limits,unlimitedReworks:true}},1);
  const step={taskId:task.id,role:'executor' as const,prompt:'implement C1',expectedRevision:saved.revision};
  for(let n=0;n<2;n++){
   const run=await runner.runRole({...step,stepKey:`execute-${n}`});await finished(runner,task.id,run.id);
   const review=await runner.runRole({...step,role:'reviewer',prompt:'review',stepKey:`review-${n}`,afterRunId:run.id});
   await finished(runner,task.id,review.id);
  }
  const next=runner.runRole({...step,stepKey:'third'});
  if(stop)await expect(next).rejects.toThrow('相同阻塞意见');
  else expect((await finished(runner,task.id,(await next).id)).state).toBe('succeeded');
 });
 it('enforces two reworks and requires evidence before marking criteria passed',async()=>{
  const {runner,task}=await setup();
  for(let i=0;i<3;i++){const run=await runner.runRole({taskId:task.id,stepKey:`execute-${i}`,role:'executor',prompt:'implement C1',expectedRevision:1});await finished(runner,task.id,run.id);}
  await expect(runner.runRole({taskId:task.id,stepKey:'fourth',role:'executor',prompt:'unnecessary polishing',expectedRevision:1})).rejects.toThrow(/上限|返工/);
  await expect(runner.closeTask({taskId:task.id,status:'succeeded',evidence:[]})).rejects.toThrow(/验收|证据/);
 });
 it('recovers interrupted persisted runs as unknown and prevents duplicate writes',async()=>{
  const {runner,task,store,release}=await setup({hold:true});const run=await runner.runRole({taskId:task.id,stepKey:'execute',role:'executor',prompt:'implement',expectedRevision:1});await runner.getRun(task.id,run.id,0,1000);
  const next=new AgentRunner(store,{grok:{} as WorkerAdapter,codex:{} as WorkerAdapter,claude:{} as WorkerAdapter});await next.initialize();
  expect((await next.getRun(task.id,run.id,0)).run.state).toBe('unknown');
  await expect(next.runRole({taskId:task.id,stepKey:'duplicate',role:'executor',prompt:'try again',expectedRevision:1})).rejects.toThrow(/未知|核实/);
  release({state:'cancelled',text:'',reason:'fixture stopped'});await finished(runner,task.id,run.id);
 });
 it('does not hash credentials or follow scope escapes while retaining an existing-work baseline',async()=>{
  const {root,base}=await setup();await writeFile(join(root,'.env'),'secret');await writeFile(join(root,'auth.json'),'secret');
  const snapshot=await captureSnapshot(root,['.']);expect(Object.keys(snapshot)).toEqual(['work.txt']);
  await expect(captureSnapshot(root,['../private'])).rejects.toThrow(/范围|目录/);
  expect(base).not.toBe(root);
 });
 it('does not interrupt a Codex worker when another Codex home switches accounts',async()=>{
  const {runner,task,store,config,root}=await setup({hold:true});
  await store.saveProjectConfig(root,{...config.settings,executor:{...config.settings.executor!,tool:'codex'}},1);
  const run=await runner.runRole({taskId:task.id,stepKey:'codex',role:'executor',prompt:'implement',expectedRevision:2});
  await runner.getRun(task.id,run.id,0,1000);
  const barrier=await runner.prepareCodexAuthSwitch(join(root,'different-codex-home'));
  expect((await runner.getRun(task.id,run.id,0)).run.state).toBe('running');
  runner.finishCodexAuthSwitch(barrier);await runner.cancelTask(task.id);
 });
 it('continues the same interrupted Codex execution after account rotation without consuming a rework',async()=>{
  const {runner,task,store,config,root}=await setup({hold:true,reworks:0});
  await store.saveProjectConfig(root,{...config.settings,executor:{...config.settings.executor!,tool:'codex'}},1);
  const run=await runner.runRole({taskId:task.id,stepKey:'initial',role:'executor',prompt:'implement',expectedRevision:2});await runner.getRun(task.id,run.id,0,1000);
  const barrier=await runner.prepareCodexAuthSwitch(process.env.CODEX_HOME??join(homedir(),'.codex'));runner.finishCodexAuthSwitch(barrier);
  const continuation=await runner.runRole({taskId:task.id,stepKey:'after-rotation',role:'executor',prompt:'continue original requirement',resumeRunId:run.id,expectedRevision:2});
  expect(continuation.id).not.toBe(run.id);await runner.cancelTask(task.id);
 });
 it('allows an auth-interrupted Codex review to resume the same artifact once',async()=>{
  const {runner,task,release}=await setup({hold:true});
  const produced=await runner.runRole({taskId:task.id,stepKey:'execute',role:'executor',prompt:'implement',expectedRevision:1});await runner.getRun(task.id,produced.id,0,1000);release({state:'succeeded',text:'implemented',reason:''});await finished(runner,task.id,produced.id);
  const review=await runner.runRole({taskId:task.id,stepKey:'review',role:'reviewer',afterRunId:produced.id,prompt:'review',expectedRevision:1});await runner.getRun(task.id,review.id,0,1000);
  const barrier=await runner.prepareCodexAuthSwitch(process.env.CODEX_HOME??join(homedir(),'.codex'));runner.finishCodexAuthSwitch(barrier);
  const resumed=await runner.runRole({taskId:task.id,stepKey:'review-resume',role:'reviewer',afterRunId:produced.id,resumeRunId:review.id,prompt:'continue review',expectedRevision:1});expect(resumed.authPaused).toBe(false);await runner.cancelTask(task.id);
 });
 it('waits for an in-flight Codex submission before declaring the auth switch barrier ready',async()=>{
  const {runner,task,store,config,root}=await setup({hold:true});await store.saveProjectConfig(root,{...config.settings,executor:{...config.settings.executor!,tool:'codex'}},1);
  let unblock!:()=>void;let entered!:()=>void;const gate=new Promise<void>(r=>{unblock=r}),reading=new Promise<void>(r=>{entered=r});const original=store.saveTask.bind(store);
  vi.spyOn(store,'saveTask').mockImplementationOnce(async value=>{entered();await gate;return original(value)});
  const pending=runner.runRole({taskId:task.id,stepKey:'starting',role:'executor',prompt:'implement',expectedRevision:2});await reading;
  const preparing=runner.prepareCodexAuthSwitch(process.env.CODEX_HOME??join(homedir(),'.codex'));unblock();const run=await pending;const barrier=await preparing;
  expect((await runner.getRun(task.id,run.id)).run.state).toBe('cancelled');runner.finishCodexAuthSwitch(barrier);
 });
 it('does not close a configured review workflow before its latest artifact was actually reviewed',async()=>{
  const {runner,task}=await setup();const run=await runner.runRole({taskId:task.id,stepKey:'execute',role:'executor',prompt:'implement',expectedRevision:1});await finished(runner,task.id,run.id);
  await expect(runner.closeTask({taskId:task.id,status:'succeeded',evidence:[{criterionId:'C1',status:'passed',evidence:'test passed'}]})).rejects.toThrow(/审查/);
 });
 it('requires each configured reviewer on the same artifact and retains the first reviewer objection',async()=>{
  const issue={criterionId:'C1',severity:'blocking' as const,description:'check the edge case',evidence:'an independent concern'};
  const {runner,task,store,config,root}=await setup({reviewSequence:[[issue],[]]});
  await store.saveProjectConfig(root,{...config.settings,reviewer2:config.settings.reviewer},1);
  const exec=await runner.runRole({taskId:task.id,stepKey:'execute',role:'executor',prompt:'implement',expectedRevision:2});
  await finished(runner,task.id,exec.id);
  const review={taskId:task.id,afterRunId:exec.id,prompt:'review',expectedRevision:2};
  const first=await runner.runRole({...review,role:'reviewer',stepKey:'one'});
  expect((await finished(runner,task.id,first.id)).findings).toEqual([issue]);
  const close={taskId:task.id,status:'succeeded' as const,evidence:[{criterionId:'C1',status:'passed' as const,evidence:'verified with the approved fixture'}]};
  await expect(runner.closeTask(close)).rejects.toThrow(/审查/);
  const second=await runner.runRole({...review,role:'reviewer2',stepKey:'two'});
  expect((await finished(runner,task.id,second.id)).findings).toEqual([]);
  await expect(runner.runRole({...review,role:'reviewer2',stepKey:'repeat-two'})).rejects.toThrow(/审查/);
  await expect(runner.closeTask(close)).rejects.toThrow(/阻塞/);
  expect((await runner.closeTask({...close,reviewNotes:'C1 was confirmed with a separate focused edge-case fixture.'})).state).toBe('succeeded');
 });
 it('rejects acceptance based on an artifact changed after review',async()=>{
  const {runner,task,root}=await setup();const run=await runner.runRole({taskId:task.id,stepKey:'execute',role:'executor',prompt:'implement',expectedRevision:1});await finished(runner,task.id,run.id);
  const review=await runner.runRole({taskId:task.id,stepKey:'review',role:'reviewer',afterRunId:run.id,prompt:'review C1',expectedRevision:1});await finished(runner,task.id,review.id);
  await writeFile(join(root,'work.txt'),'unreviewed modification');
  await expect(runner.closeTask({taskId:task.id,status:'succeeded',evidence:[{criterionId:'C1',status:'passed',evidence:'old test passed'}]})).rejects.toThrow(/变化|产物/);
 });
 it('lists task summaries without replaying full prompts and event histories',async()=>{
  const {runner,task}=await setup();const run=await runner.runRole({taskId:task.id,stepKey:'execute',role:'executor',prompt:'private handoff',expectedRevision:1});await finished(runner,task.id,run.id);
  const [summary]=await runner.listTasks(task.project.root);
  expect(summary.runs[0]).not.toHaveProperty('prompt');expect(summary.runs[0]).not.toHaveProperty('events');expect(summary).not.toHaveProperty('baseline');
 });
});
