import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startAgentHost } from '../src/agents/host';
import { AgentClient } from '../src/agents/client';
import { emptySettings } from '../src/agents/contracts';
const roots:string[]=[];const cleanup:(()=>Promise<void>)[]=[];
afterEach(async()=>{for(const action of cleanup.splice(0))await action();for(const path of roots.splice(0))await rm(path,{recursive:true,force:true});});
describe('independent local host',()=>{
 it('lets a new client recover configuration after the previous connection closes',async()=>{
  const root=await mkdtemp(join(tmpdir(),'helper-agent-host-'));roots.push(root);const data=join(root,'private');
  const host=await startAgentHost({directory:data,build:'test-build',idleMs:60000});cleanup.push(()=>host.close());
  const first=new AgentClient(data,process.execPath,'unused-host-path','test-build');
  await first.saveProjectConfig(root,emptySettings(),0);first.dispose();
  const second=new AgentClient(data,process.execPath,'unused-host-path','test-build');cleanup.push(async()=>second.dispose());
  expect((await second.getProjectConfig(root))?.revision).toBe(1);
  expect((await second.ping()).pid).toBe(process.pid);
 });
 it('does not start a service just to check whether account switching needs a barrier',async()=>{
  const root=await mkdtemp(join(tmpdir(),'helper-agent-absent-'));roots.push(root);
  const client=new AgentClient(join(root,'private'),process.execPath,'must-not-execute.cjs');cleanup.push(async()=>client.dispose());
  expect(await client.prepareCodexAuthSwitch(join(root,'codex-home'))).toBeNull();
 });
 it('does not replace an active protocol endpoint with a second host',async()=>{
  const root=await mkdtemp(join(tmpdir(),'helper-agent-owner-'));roots.push(root);const data=join(root,'private');
  const host=await startAgentHost({directory:data,build:'test-build',idleMs:60000});cleanup.push(()=>host.close());
  await expect(startAgentHost({directory:data,build:'test-build',idleMs:60000})).rejects.toThrow();
 });
});
