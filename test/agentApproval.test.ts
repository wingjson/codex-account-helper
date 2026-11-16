import { afterEach, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join,resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { configureTeamToolApproval } from '../src/agents/approval';
const roots:string[]=[];
afterEach(async()=>{for(const path of roots.splice(0))await rm(path,{recursive:true,force:true})});
it('approves only dispatch and parent plan finalization through the official config RPC',async()=>{
 const root=await mkdtemp(join(tmpdir(),'helper-agent-approval-'));roots.push(root);
 await configureTeamToolApproval(process.execPath,root,(_cmd,args,options)=>spawn(process.execPath,[resolve('test/fixtures/agents/approval-server.cjs'),...args],{...options,stdio:'pipe'}));
 const requests=JSON.parse(await readFile(join(root,'requests.json'),'utf8'));
 expect(requests.map((x:{method:string})=>x.method)).toEqual(['initialize','initialized','config/value/write','config/value/write']);
 expect(requests[2].params).toEqual({keyPath:'mcp_servers.codex_team.tools.run_role.approval_mode',value:'approve',mergeStrategy:'upsert'});
 expect(requests[3].params).toEqual({keyPath:'mcp_servers.codex_team.tools.finalize_plan.approval_mode',value:'approve',mergeStrategy:'upsert'});
});
it('reports rejection of plan-finalization approval rather than claiming configuration succeeded',async()=>{
 const root=await mkdtemp(join(tmpdir(),'helper-plan-approval-denied-'));roots.push(root);
 await expect(configureTeamToolApproval(process.execPath,root,(_cmd,args,options)=>spawn(process.execPath,[resolve('test/fixtures/agents/approval-server.cjs'),'--reject-finalize',...args],{...options,stdio:'pipe'}))).rejects.toThrow(/拒绝/);
});
