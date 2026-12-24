import { afterEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { ClaudeAdapter } from '../src/agents/adapters/claude';
import { CodexAdapter } from '../src/agents/adapters/codex';
import { GrokAdapter } from '../src/agents/adapters/grok';
import { workerRequest } from './agentFixtures';
import type { Launcher } from '../src/agents/adapters/process';
import type { WorkerEvent } from '../src/agents/contracts';
const roots:string[]=[];
const launch=(tool:string):Launcher=>(_command,args,options)=>spawn(process.execPath,[resolve('test/fixtures/agents/fake-worker.cjs'),tool,...args],{...options,stdio:'pipe'});
async function request(tool:'claude'|'codex'|'grok',role:'executor'|'reviewer'='executor',prompt='HELLO'){
  const root=await mkdtemp(join(tmpdir(),'helper-agent-adapter-'));roots.push(root);return workerRequest(root,tool,role,prompt);
}
afterEach(async()=>{for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});});
describe('official structured worker interfaces',()=>{
  it('keeps Codex reconnect notices as progress and accepts the final completed reply',async()=>{
    const r=await request('codex','reviewer','RECONNECT REVIEW_JSON');
    const events:WorkerEvent[]=[];
    const h=await new CodexAdapter(launch('codex')).start(r,e=>events.push(e));
    expect(await h.done).toEqual({state:'succeeded',text:'{"findings":[]}',reason:''});
    expect(events).toContainEqual(expect.objectContaining({kind:'error',text:'Reconnecting... 1/5'}));
  });
  it.each([['FAIL_AUTH','needs_input'],['HARD_ERROR','needs_input'],['NO_RESULT','unknown'],['EMPTY_REPLY','unknown'],['BAD_EXIT','failed']])('does not promote Codex reconnect with %s to success',async(flag,state)=>{
    const r=await request('codex','executor','RECONNECT '+flag);
    const h=await new CodexAdapter(launch('codex')).start(r,()=>{});
    expect((await h.done).state).toBe(state);
  });
  it.each(['claude','codex'] as const)('limits the %s planning role to its existing read-only native controls',async tool=>{
    const r=await request(tool);r.run.role='planReviewer';
    const adapter=tool==='claude'?new ClaudeAdapter(launch(tool)):new CodexAdapter(launch(tool));
    expect((await (await adapter.start(r,()=>{})).done).state).toBe('succeeded');
    const {args}=JSON.parse(await readFile(join(r.task.project.root,'launch.json'),'utf8'));
    if(tool==='codex'){expect(args[args.indexOf('--sandbox')+1]).toBe('read-only');}
    else{expect(args[args.indexOf('--tools')+1]).toBe('Read,Grep,Glob');expect(args[args.indexOf('--allowedTools')+1]).toBe('Read,Grep,Glob');}
  });
  it.each(['edit','execute','delete','move'])('rejects a Grok planning role %s permission request',async kind=>{
    const r=await request('grok','reviewer',`WRITE_PROBE_${kind}`);r.run.role='planReviewer';
    const handle=await new GrokAdapter(launch('grok')).start(r,()=>{});
    expect((await handle.done).state).toBe('needs_input');
    await expect(readFile(join(r.task.project.root,'permission.txt'))).rejects.toMatchObject({code:'ENOENT'});
  });
  it('uses the final Codex message as the review result while retaining commentary as progress',async()=>{
    const r=await request('codex','reviewer','REVIEW_JSON');const events:WorkerEvent[]=[];const h=await new CodexAdapter(launch('codex')).start(r,x=>events.push(x));
    expect(await h.done).toMatchObject({state:'succeeded',text:'{"findings":[]}'});expect(events.some(x=>x.text.includes('inspect'))).toBe(true);
  });
  it('reads fragmented Claude JSON and resumes the selected session without replacing the provider',async()=>{
    const r=await request('claude');r.resumeSession='chosen-session';r.run.binding.model='haiku';
    const events:WorkerEvent[]=[];const handle=await new ClaudeAdapter(launch('claude')).start(r,e=>events.push(e));
    expect(await handle.done).toMatchObject({state:'succeeded',text:'CLAUDE_OK'});
    const report=JSON.parse(await readFile(join(r.task.project.root,'launch.json'),'utf8'));
    expect(report.args).toContain('--resume');expect(report.args).toContain('chosen-session');expect(report.args).not.toContain('--continue');expect(report.args).not.toContain('--bare');
    expect(events.some(e=>e.kind==='model'&&e.text==='qwen-test')).toBe(true);
  });
  it('does not treat Claude authentication failure on stdout and exit zero as success',async()=>{
    const r=await request('claude','executor','FAIL_AUTH');const h=await new ClaudeAdapter(launch('claude')).start(r,()=>{});
    expect(await h.done).toMatchObject({state:'needs_input'});
  });
  it.each(['claude','codex'] as const)('rejects missing terminal result from %s',async tool=>{
    const r=await request(tool,'executor','NO_RESULT');const a=tool==='claude'?new ClaudeAdapter(launch(tool)):new CodexAdapter(launch(tool));
    expect((await (await a.start(r,()=>{})).done).state).toBe('unknown');
  });
  it('sends Codex model and effort explicitly and never resumes the last session',async()=>{
    const r=await request('codex','reviewer');r.run.binding.model='gpt-6.1-sol';r.run.binding.effort='ultra';
    const h=await new CodexAdapter(launch('codex')).start(r,()=>{});expect((await h.done).state).toBe('succeeded');
    const {args}=JSON.parse(await readFile(join(r.task.project.root,'launch.json'),'utf8'));
    expect(args).toContain('gpt-6.1-sol');expect(args).toContain('model_reasoning_effort="ultra"');expect(args).toContain('read-only');expect(args).not.toContain('--last');expect(args).toContain('features.multi_agent=false');
  });
  it('discovers and disables inherited MCP in the exact Codex home used by the worker',async()=>{
    const r=await request('codex','reviewer');r.profile.codexHome=join(r.task.project.root,'TEAM_HOME_TEST');
    const h=await new CodexAdapter(launch('codex')).start(r,()=>{});await h.done;
    const {args}=JSON.parse(await readFile(join(r.task.project.root,'launch.json'),'utf8'));
    expect(args).toContain(`mcp_servers.external_write_service={command=${JSON.stringify(process.execPath)},enabled=false}`);expect(args).toContain(`mcp_servers.codex_team={command=${JSON.stringify(process.execPath)},enabled=false}`);
  });
  it('uses ACP permission responses to reject writes by a Grok reviewer',async()=>{
    const r=await request('grok','reviewer','WRITE_PROBE');const h=await new GrokAdapter(launch('grok')).start(r,()=>{});
    expect((await h.done).state).toBe('needs_input');
    await expect(readFile(join(r.task.project.root,'permission.txt'))).rejects.toMatchObject({code:'ENOENT'});
  });
  it('allows an ACP executor edit without requiring per-step user clicks',async()=>{
    const r=await request('grok','executor','WRITE_PROBE');const h=await new GrokAdapter(launch('grok')).start(r,()=>{});
    expect((await h.done).state).toBe('succeeded');expect(await readFile(join(r.task.project.root,'permission.txt'),'utf8')).toBe('written');
  });
  it("reports each Grok model’s own effort levels", async () => {
    const r = await request("grok"); const result = await new GrokAdapter(launch("grok")).probe(r.profile);
    expect(result.models).toContainEqual({ id: "grok-4.7", efforts: ["low", "medium", "high", "xhigh"] });
    expect(result.models).toContainEqual({ id: "grok-4.5", efforts: ["low", "medium", "high"] });
    expect(result.defaultModel).toBe("grok-test");
  });
  it("uses the effort options returned after Grok switches models", async () => {
    const r = await request("grok"); r.run.binding.model = "grok-4.7"; r.run.binding.effort = "xhigh";
    const a = new GrokAdapter(launch("grok"));
    expect(await (await a.start(r, () => {})).done).toMatchObject({ state: "succeeded" });
    r.run.binding.model = "grok-4.5";
    await expect(a.start(r, () => {})).rejects.toThrow(/xhigh/);
  });
  it.each(['claude-sonnet-5-6', 'claude-opus-5-6'])('passes the selected Claude Code version %s to the CLI', async model => {
    const r = await request('claude', 'reviewer');
    r.run.binding.model = model;
    const adapter = new ClaudeAdapter(launch('claude'));
    const options = await adapter.probe(r.profile);
    expect(options.models).toContainEqual({id:model, efforts:['low','medium','high']});
    const handle = await adapter.start(r, () => {});
    expect((await handle.done).state).toBe('succeeded');
    const {args} = JSON.parse(await readFile(join(r.task.project.root, 'launch.json'), 'utf8'));
    expect(args[args.indexOf('--model') + 1]).toBe(model);
  });
  it("reports the levels advertised by the installed Claude CLI", async () => {
    const r = await request("claude");
    expect(await new ClaudeAdapter(launch("claude")).probe(r.profile).then(x => x.cliEfforts)).toEqual(["low", "medium", "high"]);
  });
  it('rejects unsupported Grok effort instead of silently substituting it',async()=>{
    const r=await request('grok');r.run.binding.effort='ultra';
    await expect(new GrokAdapter(launch('grok')).start(r,()=>{})).rejects.toThrow(/effort|等级|支持/);
  });
  it('cancels a running owned process and reports confirmed termination',async()=>{
    const r=await request('claude','executor','LONG');const h=await new ClaudeAdapter(launch('claude')).start(r,()=>{});
    expect(await h.cancel()).toBe(true);expect((await h.done).state).toBe('cancelled');
  });
  it('bounds Grok session setup before it can return a cancellable worker handle',async()=>{
    const r=await request('grok');
    const stalled:Launcher=(_command,args,options)=>spawn(process.execPath,[resolve('test/fixtures/agents/fake-worker.cjs'),'grok','--hang-setup',...args],{...options,stdio:'pipe'});
    await expect(new GrokAdapter(stalled,100).start(r,()=>{})).rejects.toThrow(/超时|timeout|closed/i);
  });
});
