import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { registerTeamMcp } from '../src/agents/integration';
vi.mock('../src/agents/adapters/process',async importOriginal=>{
 const actual=await importOriginal<typeof import('../src/agents/adapters/process')>();
 const {spawn}=await import('node:child_process');const {resolve}=await import('node:path');
 const launcher:import('../src/agents/adapters/process').Launcher=(_command,args,options)=>spawn(process.execPath,[resolve('test/fixtures/agents/registration-cli.cjs'),...args],{...options,stdio:'pipe'});
 return {...actual,launch:launcher,metadata:(command:string,args:string[],cwd?:string)=>actual.metadata(command,args,cwd,launcher)};
});
const roots:string[]=[];
afterEach(async()=>{for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});});
async function setup(){
 const root=await mkdtemp(join(tmpdir(),'helper-register-'));roots.push(root);
 const old=join(root,'extensions','local-tools.codex-account-helper-1.5.9-pre.12','out','agent-mcp.cjs');
 const entry=join(root,'extensions','local-tools.codex-account-helper-1.5.9-pre.14','out','agent-mcp.cjs');
 const directory=join(root,'private','agents');
 const servers=[{name:'other',enabled:true,transport:{type:'stdio',command:'other.exe',args:['untouched']}},{name:'codex_team',enabled:true,transport:{type:'stdio',command:process.execPath,args:[old,'--data',directory]}}];
 await writeFile(join(root,'mcp.json'),JSON.stringify(servers));return {root,entry,directory,servers};
}
describe('helper-owned MCP registration',()=>{
 it('upgrades an existing enabled helper during activation without changing approval settings',async()=>{
  const {root,entry,directory,servers}=await setup();
  await expect(registerTeamMcp(process.execPath,process.execPath,entry,directory,root,true)).resolves.toBe(true);
  const saved=JSON.parse(await readFile(join(root,'mcp.json'),'utf8'));
  expect(saved[0]).toEqual(servers[0]);expect(saved[1].transport.args).toEqual([resolve(entry),'--data',resolve(directory)]);
  await expect(readFile(join(root,'requests.json'))).rejects.toMatchObject({code:'ENOENT'});
  await expect(registerTeamMcp(process.execPath,process.execPath,entry,directory,root,true)).resolves.toBe(false);
 });
 it.each(['absent','disabled','newer','release'])('does not replace an %s registration during activation',async variant=>{
  const {root,entry,directory,servers}=await setup();
  if(variant==='absent')servers.pop();
  if(variant==='disabled')servers[1]!.enabled=false;
  if(variant==='newer')servers[1]!.transport.args[0]=entry.replace('pre.14','pre.15');
  if(variant==='release')servers[1]!.transport.args[0]=entry.replace('-pre.14','');
  const before=JSON.stringify(servers);await writeFile(join(root,'mcp.json'),before);
  await expect(registerTeamMcp(process.execPath,process.execPath,entry,directory,root,true)).resolves.toBe(false);
  expect(await readFile(join(root,'mcp.json'),'utf8')).toBe(before);
  await expect(readFile(join(root,'requests.json'))).rejects.toMatchObject({code:'ENOENT'});
 });
 it('replaces its previous version path and grants only dispatch and plan-finalization approval while retaining other servers',async()=>{
  const {root,entry,directory,servers}=await setup();
  await expect(registerTeamMcp(process.execPath,process.execPath,entry,directory,root)).resolves.toBe(true);
  const saved=JSON.parse(await readFile(join(root,'mcp.json'),'utf8'));
  expect(saved[0]).toEqual(servers[0]);expect(saved[1].transport.args).toEqual([resolve(entry),'--data',resolve(directory)]);
  const requests=JSON.parse(await readFile(join(root,'requests.json'),'utf8'));
  expect(requests.filter((row:{method:string})=>row.method==='config/value/write').map((row:{params:{keyPath:string}})=>row.params.keyPath)).toEqual(['mcp_servers.codex_team.tools.run_role.approval_mode','mcp_servers.codex_team.tools.finalize_plan.approval_mode']);
  await expect(registerTeamMcp(process.execPath,process.execPath,entry,directory,root)).resolves.toBe(false);
 });
 it.skipIf(process.platform!=='win32')('accepts Windows path case differences without replacing the current registration',async()=>{
  const {root,entry,directory,servers}=await setup();servers[1]!.transport.command=process.execPath.toUpperCase();
  servers[1]!.transport.args=[entry.toUpperCase(),'--data',directory.toUpperCase()];
  const before=JSON.stringify(servers);await writeFile(join(root,'mcp.json'),before);
  await expect(registerTeamMcp(process.execPath,process.execPath,entry,directory,root)).resolves.toBe(false);
  expect(await readFile(join(root,'mcp.json'),'utf8')).toBe(before);
 });
 it.each(['foreign-script','foreign-data','extra-arg','other-install-root','other-command'])('refuses %s without changing the registration',async variant=>{
  const {root,entry,directory,servers}=await setup();const transport=servers[1]!.transport;
  if(variant==='foreign-script')transport.args[0]=join(root,'foreign.cjs');
  if(variant==='foreign-data')transport.args[2]=join(root,'other-data');
  if(variant==='extra-arg')transport.args.push('--extra');
  if(variant==='other-install-root')transport.args[0]=join(root,'other-extensions','local-tools.codex-account-helper-1.5.9-pre.12','out','agent-mcp.cjs');
  if(variant==='other-command')transport.command=join(root,'foreign.exe');
  const before=JSON.stringify(servers);await writeFile(join(root,'mcp.json'),before);
  await expect(registerTeamMcp(process.execPath,process.execPath,entry,directory,root)).rejects.toThrow(/占用/);
  expect(await readFile(join(root,'mcp.json'),'utf8')).toBe(before);
  await expect(readFile(join(root,'requests.json'))).rejects.toMatchObject({code:'ENOENT'});
 });
});
