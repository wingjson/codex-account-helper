import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as vscode from 'vscode';
import { parseAuth } from '../src/accounts';
import type { AuthFile, ResetCredits } from '../src/models';
vi.mock("../src/cockpitCredentials", () => ({ CockpitCredentials: class { load = () => Promise.resolve(undefined); } }));
const ports=vi.hoisted(()=>({list:vi.fn(),consume:vi.fn(),confirm:vi.fn(),quota:vi.fn()}));
vi.mock('vscode',()=>({EventEmitter:class {event=()=>({dispose(){}});fire(){}dispose(){}},workspace:{workspaceFolders:[],getConfiguration:()=>({get:(_key:string,fallback:unknown)=>fallback})},window:{showWarningMessage:ports.confirm}}));
vi.mock('../src/provider',()=>({Provider:class {listResetCredits=ports.list;consumeResetCredit=ports.consume;quota=ports.quota;async close(){}}}));
import { Runtime } from '../src/runtime';
const roots:string[]=[];const runtimes:Runtime[]=[];
const expires=Math.floor(Date.now()/1000)+86400;
const data=(id='card-1'):ResetCredits=>({availableCount:1,credits:[{id,resetType:'codex_rate_limits',status:'available',expiresAt:expires}],checkedAt:Date.now()});
beforeEach(()=>{vi.clearAllMocks();ports.confirm.mockResolvedValue(undefined);ports.list.mockImplementation(async()=>data());ports.consume.mockResolvedValue('reset');ports.quota.mockResolvedValue({quota:{weekly:100,checkedAt:Date.now()}});});
afterEach(async()=>{for(const runtime of runtimes.splice(0))runtime.dispose();vi.restoreAllMocks();vi.unstubAllEnvs();for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});});
async function setup(){
 const directory=await mkdtemp(join(tmpdir(),'helper-reset-runtime-'));roots.push(directory);const secrets=new Map<string,string>();
 vi.stubEnv('CODEX_HOME',join(directory,'official'));
 const context={globalStorageUri:{fsPath:directory},logUri:{fsPath:join(directory,'window1','exthost','helper')},secrets:{get:async(key:string)=>secrets.get(key),store:async(key:string,value:string)=>{secrets.set(key,value);}}} as unknown as vscode.ExtensionContext;
 const make=(email:string,account:string)=>parseAuth({tokens:{id_token:`e30.${Buffer.from(JSON.stringify({email})).toString('base64url')}.fake`,access_token:`fake-${account}`,account_id:account}});
 const a=make('a@example.invalid','account-a'),b=make('b@example.invalid','account-b');b.account.enabled=false;
 const runtime=new Runtime(context);runtimes.push(runtime);vi.spyOn(runtime,'activeId').mockResolvedValue('');
 await runtime.store.saveAuth(a.account.id,a.auth);await runtime.store.saveAuth(b.account.id,b.auth);await runtime.store.update(state=>({...state,accounts:[a.account,b.account]}));
 return {runtime,context,a,b};
}
describe('manual account-bound reset cards',()=>{
 it('refreshes usage and cards for every account including disabled accounts without using a card',async()=>{
  const {runtime}=await setup();await runtime.refreshAll();
  expect(ports.list.mock.calls.map(([auth])=>(auth as AuthFile).tokens.account_id).sort()).toEqual(['account-a','account-b']);
  expect(ports.quota.mock.calls.map(([auth, , billing])=>[(auth as AuthFile).tokens.account_id,billing]))
    .toEqual([['account-a',true],['account-b',true]]);
  expect(ports.consume).not.toHaveBeenCalled();
  expect((await runtime.store.state()).accounts.map(x=>x.resetCredits?.availableCount)).toEqual([1,1]);
 });
 it('does not consume or create an attempt when the native confirmation is cancelled',async()=>{
  const displayExpiry=Date.UTC(2099,0,2,20)/1000;
  ports.list.mockResolvedValue({...data(),credits:[{...data().credits[0]!,expiresAt:displayExpiry}]});
  const {runtime,a}=await setup();await runtime.useReset(a.account.id,'card-1');
  expect(ports.confirm.mock.calls[0]?.[0]).toContain('a@example.invalid');expect(ports.consume).not.toHaveBeenCalled();
  expect(ports.confirm.mock.calls[0]?.[1]).toMatchObject({detail:expect.stringContaining('2099/01/03 04:00（北京时间）')});
  expect((await runtime.store.state()).accounts[0]?.resetAttempts??[]).toHaveLength(0);
 });
 it('uses exactly the selected disabled account and card only after native confirmation',async()=>{
  const {runtime,b}=await setup();ports.confirm.mockResolvedValue('使用 1 张重置卡');
  await runtime.useReset(b.account.id,'card-1');expect(ports.consume).toHaveBeenCalledTimes(1);
  expect(ports.consume).toHaveBeenCalledWith(expect.objectContaining({tokens:expect.objectContaining({account_id:'account-b',access_token:'fake-account-b'})}),'card-1',expect.stringMatching(/^[a-f0-9-]{36}$/));
  const account=(await runtime.store.state()).accounts.find(x=>x.id===b.account.id)!;
  expect(account.enabled).toBe(false);expect(account.resetAttempts?.at(-1)).toMatchObject({creditId:'card-1',state:'finished',outcome:'reset'});
 });
 it('refreshes selected-account quota after an official no-op without marking its card consumed',async()=>{
  const {runtime,b}=await setup();ports.confirm.mockResolvedValue('使用 1 张重置卡');ports.consume.mockResolvedValue('nothing_to_reset');
  await runtime.store.update(state=>({...state,accounts:state.accounts.map(account=>account.id===b.account.id?{...account,quota:{weekly:25,checkedAt:1}}:account)}));
  await runtime.useReset(b.account.id,'card-1');
  expect(ports.consume).toHaveBeenCalledTimes(1);
  expect(ports.quota).toHaveBeenCalledWith(expect.objectContaining({tokens:expect.objectContaining({account_id:'account-b'})}),expect.any(Function),true);
  const account=(await runtime.store.state()).accounts.find(value=>value.id===b.account.id)!;
  expect(account.quota?.weekly).toBe(100);expect(account.resetCredits?.availableCount).toBe(1);
  expect(account.resetAttempts?.at(-1)).toMatchObject({state:'finished',outcome:'nothing_to_reset'});
  expect(runtime.message).toContain('官方本次未执行重置');expect(runtime.message).toContain('未消耗重置卡');
 });
 it('keeps a card read failure separate from quota and rotation eligibility',async()=>{
  const {runtime}=await setup();ports.list.mockRejectedValue(new Error('read failed'));await runtime.refreshAll();
  const account=(await runtime.store.state()).accounts[0]!;expect(account.error).toBeUndefined();expect(account.enabled).toBe(true);expect(account.resetCreditsError).toContain('read failed');
 });
 it('rejects changed expiry after confirmation without a consume request',async()=>{
  const {runtime,a}=await setup();ports.confirm.mockResolvedValue('使用 1 张重置卡');
  ports.list.mockResolvedValueOnce(data()).mockResolvedValueOnce({...data(),credits:[{...data().credits[0]!,expiresAt:expires+100}]});
  await expect(runtime.useReset(a.account.id,'card-1')).rejects.toThrow(/变化|重新/);expect(ports.consume).not.toHaveBeenCalled();
 });
 it('persists uncertain results and blocks all further cards across window restarts',async()=>{
  const {runtime,a,context}=await setup();ports.confirm.mockResolvedValue('使用 1 张重置卡');ports.consume.mockRejectedValue(new Error('lost response'));
  await expect(runtime.useReset(a.account.id,'card-1')).rejects.toThrow(/核实|确认/);
  expect((await runtime.store.state()).accounts[0]?.resetAttempts?.at(-1)?.state).toBe('unknown');
  const other=new Runtime(context);runtimes.push(other);await expect(other.useReset(a.account.id,'card-2')).rejects.toThrow(/核实|处理/);expect(ports.consume).toHaveBeenCalledTimes(1);
 });
 it('serializes two confirmed windows so they cannot consume the same card twice',async()=>{
  const {runtime,a,context}=await setup();const other=new Runtime(context);runtimes.push(other);ports.confirm.mockResolvedValue('使用 1 张重置卡');
  let used=false;ports.list.mockImplementation(async()=>used?{availableCount:0,credits:[],checkedAt:Date.now()}:data());ports.consume.mockImplementation(async()=>{used=true;return 'reset';});
  const results=await Promise.allSettled([runtime.useReset(a.account.id,'card-1'),other.useReset(a.account.id,'card-1')]);
  expect(ports.consume).toHaveBeenCalledTimes(1);expect(results.filter(x=>x.status==='fulfilled')).toHaveLength(1);
 });
 it('rejects mismatched stored credentials before any card can be consumed',async()=>{
  const {runtime,a,b}=await setup();await runtime.store.saveAuth(a.account.id,b.auth);ports.confirm.mockResolvedValue('使用 1 张重置卡');
  await expect(runtime.useReset(a.account.id,'card-1')).rejects.toThrow(/账号|身份/);expect(ports.consume).not.toHaveBeenCalled();
 });
 it('remembers a read-confirmed redemption even if a later card list is stale',async()=>{
  const {runtime,a}=await setup();ports.confirm.mockResolvedValue('使用 1 张重置卡');ports.consume.mockRejectedValueOnce(new Error('lost response'));
  await expect(runtime.useReset(a.account.id,'card-1')).rejects.toThrow();
  ports.list.mockResolvedValueOnce({...data(),availableCount:0,credits:[{...data().credits[0]!,status:'redeemed'}]});await runtime.refreshResets(a.account.id);
  ports.list.mockResolvedValue(data());await expect(runtime.useReset(a.account.id,'card-1')).rejects.toThrow(/已经使用/);
  expect(ports.consume).toHaveBeenCalledTimes(1);
 });
 it('reports a confirmed successful reset honestly when the completion record cannot be saved',async()=>{
  const {runtime,a}=await setup();ports.confirm.mockResolvedValue('使用 1 张重置卡');
  const original=runtime.store.update.bind(runtime.store);let failFinished=true;
  vi.spyOn(runtime.store,'update').mockImplementation(async action=>{
   const next=await action(await runtime.store.state());
   if(failFinished&&next.accounts.some(x=>x.resetAttempts?.some(y=>y.state==='finished'))){failFinished=false;throw new Error('disk full');}
   return original(()=>next);
  });
  await expect(runtime.useReset(a.account.id,'card-1')).rejects.toThrow(/官方.*已确认.*本地/);
  expect(ports.consume).toHaveBeenCalledTimes(1);
  await expect(runtime.useReset(a.account.id,'card-1')).rejects.toThrow(/核实/);expect(ports.consume).toHaveBeenCalledTimes(1);
 });
 it('never sends a consume request when the pending attempt cannot be persisted',async()=>{
  const {runtime,a}=await setup();ports.confirm.mockResolvedValue('使用 1 张重置卡');
  const original=runtime.store.update.bind(runtime.store);
  vi.spyOn(runtime.store,'update').mockImplementation(async action=>{
   const next=await action(await runtime.store.state());if(next.accounts.some(x=>x.resetAttempts?.some(y=>y.state==='pending')))throw new Error('pending write failed');
   return original(()=>next);
  });
  await expect(runtime.useReset(a.account.id,'card-1')).rejects.toThrow('pending write failed');expect(ports.consume).not.toHaveBeenCalled();
 });
 it('does not overwrite confirmed success when a later quota refresh cannot save its error',async()=>{
  const {runtime,a}=await setup();ports.confirm.mockResolvedValue('使用 1 张重置卡');
  ports.quota.mockImplementation(async()=>{vi.spyOn(runtime.store,'update').mockRejectedValueOnce(new Error('late disk failure'));throw new Error('quota failure');});
  await expect(runtime.useReset(a.account.id,'card-1')).resolves.toBeUndefined();
  expect(runtime.message).toMatch(/已使用.*后续.*失败/);expect(ports.consume).toHaveBeenCalledTimes(1);
  expect((await runtime.store.state()).accounts[0]?.resetAttempts?.at(-1)).toMatchObject({state:'finished',outcome:'reset'});
 });
 it('keeps the unknown-result warning even when the unknown record cannot be saved',async()=>{
  const {runtime,a}=await setup();ports.confirm.mockResolvedValue('使用 1 张重置卡');ports.consume.mockRejectedValue(new Error('lost response'));
  const original=runtime.store.update.bind(runtime.store);
  vi.spyOn(runtime.store,'update').mockImplementation(async action=>{
   const next=await action(await runtime.store.state());if(next.accounts.some(x=>x.resetAttempts?.some(y=>y.state==='unknown')))throw new Error('disk full');
   return original(()=>next);
  });
  await expect(runtime.useReset(a.account.id,'card-1')).rejects.toThrow(/结果未确认.*阻止重复/);
  expect((await runtime.store.state()).accounts[0]?.resetAttempts?.at(-1)?.state).toBe('pending');
  expect(ports.consume).toHaveBeenCalledTimes(1);
 });
 it('runs the real automatic policy through the runtime after native account consent',async()=>{
  const {runtime,a}=await setup();ports.confirm.mockResolvedValue('允许自动使用');
  ports.list.mockResolvedValue({...data(),credits:[{...data().credits[0]!,expiresAt:Math.floor(Date.now()/1000)+1800}]});
  await runtime.setAutoReset(a.account.id,true);expect(ports.consume).not.toHaveBeenCalled();
  vi.spyOn(runtime.views,'inUse').mockResolvedValue(false);Object.assign(runtime,{initializing:false});
  await (runtime as unknown as {tick():Promise<void>}).tick();
  expect(ports.consume).toHaveBeenCalledTimes(1);expect((await runtime.store.state()).accounts[0]?.resetAttempts?.at(-1)).toMatchObject({automatic:true,outcome:'reset'});
  expect((await runtime.store.state()).accounts[0]?.quota?.weekly).toBe(100);
 });
});
