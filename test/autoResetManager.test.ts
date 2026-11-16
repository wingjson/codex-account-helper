import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as vscode from 'vscode';
import { parseAuth } from '../src/accounts';
import { Store } from '../src/store';
import { ResetManager } from '../src/resetManager';
import type { AuthFile, ResetCredit, ResetCredits, ResetOutcome } from '../src/models';
vi.mock('vscode',()=>({}));
const roots:string[]=[];
afterEach(async()=>{for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});});
async function setup(){
 const directory=await mkdtemp(join(tmpdir(),'helper-expiring-reset-'));roots.push(directory);const secrets=new Map<string,string>();
 const store=new Store({globalStorageUri:{fsPath:directory},secrets:{get:async(key:string)=>secrets.get(key),store:async(key:string,value:string)=>{secrets.set(key,value);}}} as unknown as vscode.ExtensionContext);
 const make=(email:string,id:string)=>parseAuth({tokens:{id_token:`e30.${Buffer.from(JSON.stringify({email})).toString('base64url')}.fake`,access_token:`fake-${id}`,account_id:id}});
 const a=make('a@example.invalid','account-a'),b=make('b@example.invalid','account-b');b.account.enabled=false;
 await store.saveAuth(a.account.id,a.auth);await store.saveAuth(b.account.id,b.auth);await store.update(state=>({...state,accounts:[a.account,b.account]}));
 let now=Date.parse('2026-11-03T20:00:00Z');const rows=new Map<string,ResetCredit[]>();
 const card=(id:string,seconds:number|null|undefined):ResetCredit=>({id,status:'available',resetType:'codex_rate_limits',expiresAt:seconds===null?null:seconds===undefined?undefined:now/1000+seconds});
 rows.set('account-a',[card('earliest',1800),card('later',3500)]);rows.set('account-b',[card('b-card',1200)]);
 const provider={listResetCredits:vi.fn(async(auth:AuthFile):Promise<ResetCredits>=>{const credits=structuredClone(rows.get(auth.tokens.account_id)??[]);return {credits,availableCount:credits.filter(c=>c.status==='available').length,checkedAt:now};}),consumeResetCredit:vi.fn(async(auth:AuthFile,id:string,_requestId:string):Promise<ResetOutcome>=>{rows.set(auth.tokens.account_id,(rows.get(auth.tokens.account_id)??[]).map(c=>c.id===id?{...c,status:'redeemed'}:c));return 'reset';})};
 const manager=new ResetManager(store,provider,async(id,auth)=>store.saveAuth(id,auth),()=>now);
 const enable=async(id:string,value=true)=>store.update(state=>({...state,accounts:state.accounts.map(x=>x.id===id?{...x,autoResetBeforeExpiry:value}:x)}));
 return {store,a,b,provider,manager,rows,card,enable,now:()=>now,advance:(milliseconds:number)=>{now+=milliseconds;},newManager:()=>new ResetManager(store,provider,async(id,auth)=>store.saveAuth(id,auth),()=>now)};
}
describe('opt-in expiry reset policy',()=>{
 it('does not even read card APIs for default-off accounts',async()=>{
  const {manager,provider}=await setup();expect(await manager.autoUseExpiring()).toEqual({checked:0,used:0,failed:0});expect(provider.listResetCredits).not.toHaveBeenCalled();expect(provider.consumeResetCredit).not.toHaveBeenCalled();
 });
 it('uses one earliest-expiring card for only the explicitly authorized account',async()=>{
  const {manager,provider,a,enable,store}=await setup();await enable(a.account.id);
  expect(await manager.autoUseExpiring()).toMatchObject({checked:1,used:1,failed:0});expect(provider.consumeResetCredit).toHaveBeenCalledTimes(1);
  expect(provider.consumeResetCredit).toHaveBeenCalledWith(expect.objectContaining({tokens:expect.objectContaining({account_id:'account-a'})}),'earliest',expect.any(String));
  expect((await store.state()).accounts[0]?.resetAttempts?.at(-1)).toMatchObject({automatic:true,outcome:'reset',state:'finished'});
 });
 it('keeps rotation participation separate from an explicitly enabled expiry policy',async()=>{
  const {manager,provider,b,enable}=await setup();await enable(b.account.id);await manager.autoUseExpiring();
  expect(provider.consumeResetCredit).toHaveBeenCalledWith(expect.objectContaining({tokens:expect.objectContaining({account_id:'account-b'})}),'b-card',expect.any(String));
 });
 it.each([3601,0,-1,null,undefined])('does not use cards outside the known future one-hour window: %s',async seconds=>{
  const {manager,provider,a,enable,rows,card}=await setup();rows.set('account-a',[card('ineligible',seconds)]);await enable(a.account.id);
  await manager.autoUseExpiring();expect(provider.consumeResetCredit).not.toHaveBeenCalled();
 });
 it('includes the exact one-hour boundary',async()=>{
  const {manager,provider,a,enable,rows,card}=await setup();rows.set('account-a',[card('boundary',3600)]);await enable(a.account.id);await manager.autoUseExpiring();expect(provider.consumeResetCredit).toHaveBeenCalledTimes(1);
 });
 it('rechecks authorization after the read request before any use can occur',async()=>{
  const {manager,provider,a,enable}=await setup();await enable(a.account.id);const read=provider.listResetCredits.getMockImplementation()!;
  provider.listResetCredits.mockImplementation(async auth=>{const cards=await read(auth);await enable(a.account.id,false);return cards;});
  await manager.autoUseExpiring();expect(provider.consumeResetCredit).not.toHaveBeenCalled();
 });
 it('rechecks expiry after a slow read rather than using an already expired card',async()=>{
  const {manager,provider,a,enable,advance,rows,card}=await setup();rows.set('account-a',[card('almost-expired',5)]);await enable(a.account.id);const read=provider.listResetCredits.getMockImplementation()!;
  provider.listResetCredits.mockImplementation(async auth=>{const cards=await read(auth);advance(10000);return cards;});
  await manager.autoUseExpiring();expect(provider.consumeResetCredit).not.toHaveBeenCalled();
 });
 it('serializes windows and persists a one-minute cooldown across manager restarts',async()=>{
  const {manager,provider,a,enable,newManager}=await setup();await enable(a.account.id);await Promise.all([manager.autoUseExpiring(),newManager().autoUseExpiring()]);
  await newManager().autoUseExpiring();expect(provider.consumeResetCredit).toHaveBeenCalledTimes(1);
 });
 it('allows later eligibility checks after nothing-to-reset without chaining cards in one check',async()=>{
  const {manager,provider,a,enable,advance}=await setup();await enable(a.account.id);provider.consumeResetCredit.mockResolvedValue('nothing_to_reset');
  expect(await manager.autoUseExpiring()).toMatchObject({used:0});await manager.autoUseExpiring();expect(provider.consumeResetCredit).toHaveBeenCalledTimes(1);
  advance(61000);await manager.autoUseExpiring();expect(provider.consumeResetCredit).toHaveBeenCalledTimes(2);expect(provider.consumeResetCredit.mock.calls.every(x=>x[1]==='earliest')).toBe(true);
 });
 it('blocks all future automatic cards after an uncertain response',async()=>{
  const {manager,provider,a,enable,advance,newManager,store}=await setup();await enable(a.account.id);provider.consumeResetCredit.mockRejectedValue(new Error('lost response'));
  expect(await manager.autoUseExpiring()).toMatchObject({failed:1,used:0});advance(120000);await newManager().autoUseExpiring();expect(provider.consumeResetCredit).toHaveBeenCalledTimes(1);
  expect((await store.state()).accounts[0]?.autoResetMessage).toMatch(/核实|确认/);
 });
 it('checks a late permission revocation inside the final metadata transaction',async()=>{
  const {manager,provider,a,enable,store}=await setup();await enable(a.account.id);const original=store.auth.bind(store);let reads=0;
  vi.spyOn(store,'auth').mockImplementation(async id=>{const auth=await original(id);if(++reads===2)await enable(a.account.id,false);return auth;});
  await manager.autoUseExpiring();expect(provider.consumeResetCredit).not.toHaveBeenCalled();expect((await store.state()).accounts[0]?.autoResetBeforeExpiry).toBe(false);
 });
 it('does not send a request when a card expires while pending is being persisted',async()=>{
  const {manager,provider,a,enable,store,rows,card,advance}=await setup();rows.set('account-a',[card('nearly-expired',5)]);await enable(a.account.id);
  const original=store.update.bind(store);let delayed=false;
  vi.spyOn(store,'update').mockImplementation(async action=>{await original(action);if(!delayed&&(await store.state()).accounts.some(x=>x.resetAttempts?.some(t=>t.state==='pending'))){delayed=true;advance(6000);}});
  await manager.autoUseExpiring();expect(provider.consumeResetCredit).not.toHaveBeenCalled();expect((await store.state()).accounts[0]?.resetAttempts?.at(-1)?.state).toBe('finished');
 });
 it('respects disable after persistence and before sending the request',async()=>{
  const {manager,provider,a,enable,store}=await setup();await enable(a.account.id);const original=store.update.bind(store);let revoked=false;
  vi.spyOn(store,'update').mockImplementation(async action=>{await original(action);if(!revoked&&(await store.state()).accounts.some(x=>x.resetAttempts?.some(t=>t.state==='pending'))){revoked=true;await enable(a.account.id,false);}});
  await manager.autoUseExpiring();expect(provider.consumeResetCredit).not.toHaveBeenCalled();expect((await store.state()).accounts[0]?.resetAttempts?.at(-1)?.state).toBe('finished');
 });
 it('invalidates exhausted cached quota immediately after a confirmed reset',async()=>{
  const {manager,a,enable,store}=await setup();await enable(a.account.id);await store.update(state=>({...state,accounts:state.accounts.map(x=>x.id===a.account.id?{...x,quota:{hourly:0,weekly:0,checkedAt:Date.now()}}:x)}));
  await manager.autoUseExpiring();expect((await store.state()).accounts[0]?.quota).toBeUndefined();
 });
 it('does not leave exhausted cached quota usable when recording a known success fails',async()=>{
  const {manager,a,enable,store,provider}=await setup();await enable(a.account.id);await store.update(state=>({...state,accounts:state.accounts.map(x=>x.id===a.account.id?{...x,quota:{hourly:0,weekly:0,checkedAt:Date.now()}}:x)}));
  const original=store.update.bind(store);let failFinished=true;
  vi.spyOn(store,'update').mockImplementation(async action=>{const next=await action(await store.state());if(failFinished&&next.accounts.some(x=>x.resetAttempts?.some(t=>t.state==='finished'))){failFinished=false;throw new Error('disk failure');}return original(()=>next);});
  await manager.autoUseExpiring();expect(provider.consumeResetCredit).toHaveBeenCalledTimes(1);expect((await store.state()).accounts[0]?.quota).toBeUndefined();
 });
});
