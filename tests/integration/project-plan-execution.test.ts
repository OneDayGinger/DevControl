import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ProjectPlan, ProjectPlanOutput } from '../../src/api/contracts.js';
import { Daemon } from '../../src/daemon/server.js';
import { ClaudeCliAdapter, type ClaudeAdapter } from '../../src/runner/claude-adapter.js';
import { loadProjectConfig } from '../../src/services/project-service.js';
import { hashPlan, readPlannerContext } from '../../src/supervisor/project-planner.js';
import { silentLogger } from '../../src/util/logger.js';
import { FAKE_CLAUDE, gitIn, makeHome, type TestHome } from '../helpers.js';

let h: TestHome | undefined;
let daemon: Daemon | undefined;
let starts: string[] = [];
let active = 0;
let peak = 0;
const worker = { preferred:'sonnet',complexity:'low',maxTurns:10,maxBudgetUsd:0.5 } as const;
const planned = (id:string, file:string, deps:string[]=[]): ProjectPlanOutput['tasks'][number] => ({id,title:id,objective:`Implement ${id}`,allowedPaths:[file],contextFiles:[],dependencies:deps,acceptanceCriteria:['Check implementation'],outOfScope:['Other files'],worker});
async function start(options: { enabled?:boolean; fail?:boolean; parallel?:boolean } = {}) {
  h ??= makeHome({ projectYaml:[ 'claude: { model: sonnet, maxTurns: 20, maxBudgetUsd: 1 }',
    ...(options.parallel===false?[]:['multiplexing: { maxReservedBudgetUsd: 1 }']),
    `verification: { commands: [{name: check, run: [${JSON.stringify(process.execPath)}, "-e", "process.exit(0)"], timeoutSeconds: 20}] }` ] });
  const real = new ClaudeCliAdapter({claudePath:FAKE_CLAUDE,skipAuthCheck:true,env:h.env});
  const adapter:ClaudeAdapter = {preflight:()=>real.preflight(), async start(o) {
    const id = /Goal: Implement ([ABC])/.exec(o.prompt)?.[1] ?? '?'; starts.push(id);
    if (id==='C') {
      if (!fs.existsSync(path.join(o.cwd,'a.txt')) || !fs.existsSync(path.join(o.cwd,'b.txt'))) throw new Error('Missing verified dependencies');
    }
    const p = await real.start({...o,prompt:o.prompt+`\n<!-- fake: write ${id.toLowerCase()}.txt ${id} -->\n<!-- fake: sleep 1500 -->\n`+(options.fail && id==='A'?'<!-- fake: result-error stopped -->\n':'')});
    active++; peak=Math.max(peak,active); void p.exited.finally(()=>active--); return p;
  }};
  daemon=await Daemon.start({config:h.config,logger:silentLogger,port:0,env:h.env,adapter,automationEnabled:options.enabled??true});
  return daemon;
}
function seed(d:Daemon, tasks:ProjectPlanOutput['tasks'],layers:string[][],provider='openai',approved=true):ProjectPlan {
  const p=loadProjectConfig(h!.config,'demo'); const ctx=readPlannerContext(p,[]);
  // Synthetic completed planning request; the real external provider is never invoked by the test.
  const {request}=d.store.chat.createRequest({projectId:'demo',idempotencyKey:crypto.randomUUID(),manifestHash:'test',provider,actor:'api',intent:'PLAN'});
  d.store.chat.transition(request.id,'PREPARING'); d.store.chat.transition(request.id,'COMPLETED');
  const fields={id:request.id,projectId:'demo',baseCommit:ctx.baseCommit,policyHash:ctx.policyHash,provider,output:{summary:'test plan',tasks},layers};
  const plan:ProjectPlan={...fields,hash:hashPlan(fields),status:'DRAFT',createdAt:new Date().toISOString(),approvedAt:null,approvedBy:null};
  d.store.projectPlans.create(plan);
  return approved ? d.projectChat.approvePlan('demo',plan.id,plan.hash,true,'api') : plan;
}
async function execute(p:ProjectPlan, confirm=true,maxBudgetUsd=1.5) {
  const response=await fetch(`http://127.0.0.1:${daemon!.port}/api/projects/demo/plans/${p.id}/execute`,{method:'POST',headers:{authorization:`Bearer ${daemon!.token}`,'content-type':'application/json'},body:JSON.stringify({hash:p.hash,confirm,maxBudgetUsd,actor:'api'})});
  return response.status;
}
afterEach(async()=>{await daemon?.stop();daemon=undefined;h?.cleanup();h=undefined;starts=[];active=0;peak=0;});

describe('DC-V2-10 project plan execution (offline)',()=>{
  it('refuses unapproved, unconfirmed, fake, stale and underfunded plans without dispatch',async()=>{
    const d=await start();const tasks=[planned('A','a.txt')];
    const draft=seed(d,tasks,[['A']],'openai',false);
    expect(await execute(draft)).toBe(409);
    const fake=seed(d,tasks,[['A']],'fake');expect(await execute(fake)).toBe(409);
    const valid=seed(d,tasks,[['A']]);expect(await execute(valid,false)).toBe(400);expect(await execute(valid,true,0.1)).toBe(400);
    gitIn(h!.repo,'commit','--allow-empty','-m','base moved');expect(await execute(valid)).toBe(409);
    expect(starts).toEqual([]);expect(d.store.tasks.list()).toHaveLength(0);
  });
  it('requires the existing automation opt-in',async()=>{
    const d=await start({enabled:false});const p=seed(d,[planned('A','a.txt')],[['A']]);
    expect(await execute(p)).toBe(409);expect(starts).toEqual([]);
  });
  it('dispatches parallel roots once, integrates verified files, and delivers them to the dependent worker',async()=>{
    const d=await start();const p=seed(d,[planned('A','a.txt'),planned('B','b.txt'),planned('C','c.txt',['A','B'])],[['A','B'],['C']]);
    const initial=gitIn(h!.repo,'rev-parse','HEAD');
    expect(await execute(p)).toBe(202);expect(await execute(p)).toBe(202);
    await d.planExecutor.waitFor(p.id);
    const e=d.planExecutor.get('demo',p.id)!;
    expect(e.status,e.detail).toBe('AWAITING_REVIEW');expect(e.steps.map(s=>s.status)).toEqual(['VERIFIED','VERIFIED','VERIFIED']);
    expect(starts.sort()).toEqual(['A','B','C']);expect(peak).toBe(2);expect(e.reservedUsd).toBe(1.5);
    expect(e.integrationChecks).toHaveLength(1);expect(e.integrationChecks[0]?.status).toBe('PASS');
    for(const f of ['a.txt','b.txt','c.txt']) expect(gitIn(h!.repo,'show',`${e.candidateCommit}:${f}`)).toBe(f[0]!.toUpperCase());
    expect(gitIn(h!.repo,'rev-parse','HEAD')).toBe(initial);expect(gitIn(h!.repo,'status','--porcelain')).toBe('');
    expect(d.store.tasks.list().every(t=>t.status==='AWAITING_REVIEW')).toBe(true);
    await d.stop();daemon=undefined;const restarted=await start();
    expect(restarted.planExecutor.get('demo',p.id)).toEqual(e);expect(await execute(p)).toBe(202);expect(starts).toHaveLength(3);
  },60_000);
  it('preserves an independent success but never starts dependents or retries after failure',async()=>{
    const d=await start({fail:true});const p=seed(d,[planned('A','a.txt'),planned('B','b.txt'),planned('C','c.txt',['A'])],[['A','B'],['C']]);
    expect(await execute(p)).toBe(202);await d.planExecutor.waitFor(p.id);
    const e=d.planExecutor.get('demo',p.id)!;
    expect(e.status).toBe('NEEDS_HUMAN');expect(e.steps.map(s=>s.status)).toEqual(['BLOCKED','VERIFIED','PENDING']);
    expect(await execute(p)).toBe(202);expect(starts.sort()).toEqual(['A','B']);expect(e.reservedUsd).toBe(1);
  },45_000);
  it('uses serial execution if multiplexing was not opted in',async()=>{
    const d=await start({parallel:false});const p=seed(d,[planned('A','a.txt'),planned('B','b.txt')],[['A','B']]);
    expect(await execute(p)).toBe(202);await d.planExecutor.waitFor(p.id);
    const e=d.planExecutor.get('demo',p.id)!;
    expect(e.status,e.detail).toBe('AWAITING_REVIEW');expect(peak).toBe(1);expect(e.integrationChecks).toHaveLength(0);
    expect(gitIn(h!.repo,'show',`${e.candidateCommit}:a.txt`)).toBe('A');
    expect(gitIn(h!.repo,'show',`${e.candidateCommit}:b.txt`)).toBe('B');
  },45_000);
  it('stops an approved execution and does not replay it after restart',async()=>{
    const d=await start({parallel:false});const p=seed(d,[planned('A','a.txt'),planned('B','b.txt')],[['A'],['B']]);
    // Use a consistent dependency graph for the serial case.
    expect(await execute(p)).toBe(409);
    const valid=seed(d,[planned('A','a.txt'),planned('B','b.txt',['A'])],[['A'],['B']]);
    expect(await execute(valid)).toBe(202);
    await d.planExecutor.stop('demo',valid.id);
    const stopped=d.planExecutor.get('demo',valid.id)!;
    expect(stopped.status).toBe('INTERRUPTED');expect(stopped.steps[1]?.status).toBe('PENDING');
    await d.stop();daemon=undefined;const restarted=await start();
    expect(restarted.planExecutor.get('demo',valid.id)).toEqual(stopped);
    const before=starts.length;expect(await execute(valid)).toBe(202);expect(starts.length).toBe(before);
  },45_000);

});
