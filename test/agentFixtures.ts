import { randomUUID } from 'node:crypto';
import type { WorkerRequest, TaskRecord, RunRecord } from '../src/agents/contracts';
export function workerRequest(root: string, tool: 'claude' | 'codex' | 'grok', role: 'executor' | 'reviewer' = 'executor', prompt = 'HELLO'): WorkerRequest {
  const task: TaskRecord = { schemaVersion: 1, id: randomUUID(), project: { id: 'a'.repeat(32), root }, state: 'active', goal: 'test', scope: ['.'], criteria: [{id:'C1',description:'test'}], createdAt: Date.now(), updatedAt: Date.now(), limits: {reworks:2,runMinutes:30,taskMinutes:90}, baseline:{}, runs:[], evidence:[], reason:'' };
  const run: RunRecord = {id:randomUUID(),taskId:task.id,stepKey:'first',role,state:'queued',binding:{tool,model:null,effort:null,instructions:''},configRevision:1,requestHash:'hash',prompt,afterRunId:null,resumeRunId:null,sessionId:null,actualModel:null,pid:null,command:process.execPath,codexHome:null,authPaused:false,startedAt:Date.now(),endedAt:null,result:'',reason:'',artifactId:null,snapshot:null,findings:[],events:[]};
  return { task, run, profile: {command:process.execPath}, resumeSession:null };
}
