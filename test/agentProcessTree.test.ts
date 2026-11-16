import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { buildGuard } from '../tools/build-guard.mjs';
let root='',guard='';
beforeAll(async()=>{root=await mkdtemp(join(tmpdir(),'helper-job-guard-'));if(process.platform==='win32')guard=await buildGuard(root);});
afterAll(async()=>{if(root)await rm(root,{recursive:true,force:true});});
function guardArgs(id=randomUUID()){return ['--job',id,'--owner',String(process.pid),'--birth',String(Math.round(Date.now()-process.uptime()*1000)),process.execPath]}
function alive(pid:number){try{process.kill(pid,0);return true;}catch{return false;}}
async function stopped(pid:number){const deadline=Date.now()+4000;while(Date.now()<deadline&&alive(pid))await delay(25);expect(alive(pid)).toBe(false);}
describe.runIf(process.platform==='win32')('Windows owned process job',()=>{
 it('reconciles an orphan by its original job UUID without using a persisted PID',async()=>{
  const id=randomUUID();const child=spawn(guard,[...guardArgs(id),resolve('test/fixtures/agents/tree-worker.cjs'),'hold',root],{windowsHide:true,stdio:'pipe'});child.stderr.resume();
  await new Promise<void>((r,j)=>{child.stdout.once('data',()=>r());child.once('error',j)});const closed=new Promise(r=>child.once('close',r));
  const pid=Number(await readFile(join(root,'child.pid'),'utf8'));
  const stop=spawn(guard,['--stop-job',id,'--require-existing'],{windowsHide:true,stdio:'pipe'});let output='';stop.stdout.on('data',x=>output+=x);stop.stderr.resume();stop.stdin.end();
  expect(await new Promise(r=>stop.once('close',r))).toBe(0);expect(JSON.parse(output)).toEqual({id,stopped:true});await closed;await stopped(pid);
 });
 it('does not accept a missing job as stopped when a live host still owns pending work',async()=>{
  const child=spawn(guard,['--stop-job',randomUUID(),'--require-existing'],{windowsHide:true,stdio:'pipe'});child.stdout.resume();child.stderr.resume();child.stdin.end();
  expect(await new Promise(r=>child.once('close',r))).toBe(70);
 });
 it('refuses delayed startup after the original host is gone',async()=>{
  const args=guardArgs();args[3]='2147483647';const child=spawn(guard,[...args,resolve('test/fixtures/agents/tree-worker.cjs'),'echo'],{windowsHide:true,stdio:'pipe'});child.stdout.resume();child.stderr.resume();child.stdin.end();
  expect(await new Promise(r=>child.once('close',r))).toBe(70);
 });
 it('preserves Unicode, quoted argv and stdin without invoking a shell',async()=>{
  const args=['quoted"value','trailing\\','hello \u4e2d\u6587','mcp_servers."key".enabled=false'];
  const child=spawn(guard,[...guardArgs(),resolve('test/fixtures/agents/tree-worker.cjs'),'echo',...args],{windowsHide:true,stdio:'pipe'});
  let output='';child.stdout.on('data',x=>output+=x);child.stderr.resume();child.stdin.end('stdin \u4e2d\u6587');
  const code=await new Promise(r=>child.once('close',r));expect(code).toBe(0);expect(JSON.parse(output)).toEqual({args,text:'stdin \u4e2d\u6587'});
 });
 it('kills detached descendants when the owned guard is cancelled',async()=>{
  const child=spawn(guard,[...guardArgs(),resolve('test/fixtures/agents/tree-worker.cjs'),'hold',root],{windowsHide:true,stdio:'pipe'});child.stderr.resume();
  await new Promise<void>((r,j)=>{child.stdout.once('data',()=>r());child.once('error',j);});
  const pid=Number(await readFile(join(root,'child.pid'),'utf8'));expect(alive(pid)).toBe(true);
  child.kill();await new Promise(r=>child.once('close',r));await stopped(pid);
 });
 it('also stops detached background children after normal worker completion',async()=>{
  const child=spawn(guard,[...guardArgs(),resolve('test/fixtures/agents/tree-worker.cjs'),'finish',root],{windowsHide:true,stdio:'pipe'});child.stdout.resume();child.stderr.resume();
  const code=await new Promise(r=>child.once('close',r));expect(code).toBe(0);
  const pid=Number(await readFile(join(root,'child.pid'),'utf8'));await stopped(pid);
 });
});
