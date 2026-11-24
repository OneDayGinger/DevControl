/**
 * DC-V2-06.1: REAL HTTP -> daemon -> project chat service -> SQLite integration.
 * All tests run offline (tests/setup/no-network.ts). A Fake Supervisor never uses OpenAI.
 */
import crypto from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { Daemon } from '../../src/daemon/server.js';
import path from 'node:path';
import { BudgetLedger } from '../../src/supervisor/budget-guard.js';
import { MODE_MODEL } from '../../src/supervisor/policy.js';
import { fakeOpenAI } from '../supervisor-helpers.js';
import { loadSupervisorConfig, supervisorEnv } from '../../src/supervisor/config.js';
import { FakeSupervisorAdapter } from '../../src/supervisor/fake-adapter.js';
import { silentLogger } from '../../src/util/logger.js';
import { gitIn, makeHome, type TestHome } from '../helpers.js';

let home: TestHome | undefined;
let daemon: Daemon | undefined;
let fake: FakeSupervisorAdapter | undefined;

async function start(disabled = false): Promise<Daemon> {
  if (!home) {
    home = makeHome({
      projectYaml: ['externalReview: { enabled: true }'],
      env: {
        DEVCONTROL_SUPERVISOR_PROVIDER: 'fake',
        DEVCONTROL_GPT_DISABLED: disabled ? 'true' : 'false',
      },
    });
  }
  fake = new FakeSupervisorAdapter();
  daemon = await Daemon.start({
    config: home.config,
    logger: silentLogger,
    port: 0,
    env: home.env,
    supervisor: loadSupervisorConfig(supervisorEnv(home.home, home.env)),
    fakeSupervisor: fake,
  });
  return daemon;
}

async function api(method: string, endpoint: string, body?: unknown) {
  if (!daemon) throw new Error('daemon not running');
  const response = await fetch(`http://127.0.0.1:${daemon.port}/api${endpoint}`, {
    method,
    headers: {
      authorization: `Bearer ${daemon.token}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: (await response.json()) as Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
}

const requestKey = () => crypto.randomUUID();
const requestBody = (text: string, manifestHash: string, idempotencyKey = requestKey(), confirmExternalTransfer = true) => ({
  text, manifestHash, idempotencyKey, confirmExternalTransfer, actor: 'dashboard' as const,
});

async function preview(text: string) {
  return api('POST', '/projects/demo/chat/preview', { text });
}

async function send(text: string, key = requestKey()) {
  const p = await preview(text);
  expect(p.status).toBe(200);
  const r = await api('POST', '/projects/demo/chat/messages', requestBody(text, p.body.manifestHash, key));
  return { p, r };
}

afterEach(async () => {
  await daemon?.stop();
  daemon = undefined;
  home?.cleanup();
  home = undefined;
  fake = undefined;
  expect((globalThis as { __blockedExternalRequests?: string[] }).__blockedExternalRequests).toEqual([]);
});

describe('DC-V2-06.1: project-scoped chat over HTTP (offline)', () => {
  it('DC-V2-10.1: old project chat reservations count globally but do not exhaust a real Task quota', async () => {
    home = makeHome({ projectYaml: ['externalReview: { enabled: true }'], env: {
      DEVCONTROL_SUPERVISOR_PROVIDER: 'openai', OPENAI_API_KEY: 'sk-offline-chat-test-key',
      DEVCONTROL_GPT_OP_MAX_REQUESTS_24H: '3',
    } });
    const sup = loadSupervisorConfig(supervisorEnv(home.home, home.env));
    const ledger = BudgetLedger.open(sup.ledgerPath, { create: true, markerPath: path.join(home.config.dataDir, 'gpt-ledger.json') })!;
    for (let i = 0; i < 2; i++) {
      const r = ledger.reserve({ mode: 'operational', model: MODE_MODEL.operational, requestKind: 'ASK', projectId: 'demo', taskId: '__project_chat__', inputTokens: 1000, maxOutputTokens: 200 }, sup.operationalLimits);
      ledger.consume(r.id);
    }
    ledger.close();
    const transport = fakeOpenAI({ output: () => ({ summary: 'offline plan', tasks: [{ id: 'A', title: 'change app', objective: 'update file', dependencies: [], contextFiles: ['src/app.txt'], allowedPaths: ['src/app.txt'], acceptanceCriteria: ['file updated'], outOfScope: ['other files'], worker: { preferred: 'sonnet', complexity: 'low', maxTurns: 10, maxBudgetUsd: 0.5 } }] }) });
    const d = await Daemon.start({ config: home.config, logger: silentLogger, port: 0, env: home.env, supervisor: sup, openaiFetch: transport.fetch });
    daemon = d;
    const fields = { text: 'plan a small change', intent: 'PLAN', contextFiles: ['src/app.txt'] };
    const submit = async () => {
      const p = await api('POST', '/projects/demo/chat/preview', fields);
      expect(p.status).toBe(200);
      const r = await api('POST', '/projects/demo/chat/messages', { ...requestBody(fields.text, p.body.manifestHash), ...fields });
      expect(r.status).toBe(202);
      return d.projectChat.waitFor(r.body.request.id);
    };
    expect((await submit()).status).toBe('COMPLETED');
    expect((await api('GET', '/projects/demo/chat')).body.plans).toHaveLength(1);
    const blocked = await submit();
    expect(blocked.status).toBe('BLOCKED');
    expect(blocked.blockDetail).toContain('24h limit');
    expect(transport.calls).toHaveLength(1);
    const status = await api('GET', '/supervisor/status?project=demo');
    expect(status.body.ledger.meters.operational).toMatchObject({ last24h: 3, taskRequests: null });
  });

  it('DC-V2-10.1: HTTP 401 locks further project chat calls until daemon restart', async () => {
    home = makeHome({ projectYaml: ['externalReview: { enabled: true }'], env: {
      DEVCONTROL_SUPERVISOR_PROVIDER: 'openai', OPENAI_API_KEY: 'sk-offline-chat-test-key',
    } });
    const transport = fakeOpenAI({ mode: 'http-401' });
    const d = await Daemon.start({ config: home.config, logger: silentLogger, port: 0, env: home.env, supervisor: loadSupervisorConfig(supervisorEnv(home.home, home.env)), openaiFetch: transport.fetch });
    daemon = d;
    const first = await send('first chat');
    expect(await d.projectChat.waitFor(first.r.body.request.id)).toMatchObject({ status: 'FAILED', errorCode: 'HTTP_401' });
    const second = await send('second chat');
    expect(second.p.body.wouldBlock.reason).toBe('AUTH_REJECTED');
    expect(second.r.body.request).toMatchObject({ status: 'BLOCKED', blockReason: 'AUTH_REJECTED' });
    expect(transport.calls).toHaveLength(1);
    const status = await api('GET', '/supervisor/status?project=demo');
    expect(status.body.ledger.meters.operational.last24h).toBe(1);
  });

  it('a project with no Tasks can send and retrieve a fake conversation, persisted after daemon restart', async () => {
    const d = await start();
    expect(d.store.tasks.list({ projectId: 'demo' })).toHaveLength(0);
    const before = await api('GET', '/projects/demo/chat');
    expect(before.status).toBe(200);
    expect(before.body.messages).toHaveLength(0);
    expect(fake?.calls).toBe(0); // GET must NEVER invoke any model

    const text = '프로젝트 현재 상태가 어때?';
    const { r } = await send(text);
    expect(r.status).toBe(202);
    expect(r.body.created).toBe(true);
    expect(r.body.request.id).toBeTruthy();
    const settled = await d.projectChat.waitFor(r.body.request.id);
    expect(settled.status).toBe('COMPLETED');
    expect(fake?.calls).toBe(1);

    const thread = await api('GET', '/projects/demo/chat');
    expect(thread.status).toBe(200);
    expect(thread.body.messages.map((m: {role:string}) => m.role)).toEqual(['human', 'assistant']);
    expect(thread.body.messages[0].content).toBe(text);
    expect(thread.body.messages[1].content).toContain('Fake project chat reply to:');
    expect(thread.body.messages[1].content).toContain(text);
    expect(thread.body.requests[0].status).toBe('COMPLETED');

    await d.stop();
    daemon = undefined;
    await start();
    const afterRestart = await api('GET', '/projects/demo/chat');
    expect(afterRestart.body.messages).toEqual(thread.body.messages);
    expect(afterRestart.body.requests[0].status).toBe('COMPLETED');
    expect(fake?.calls).toBe(0); // loading history never calls the fake model
  });

  it('idempotency reuses the same request; changing its text or project does not silently replay a different answer', async () => {
    const d = await start();
    const key = requestKey();
    const { p, r } = await send('hello project', key);
    expect(r.status).toBe(202);
    await d.projectChat.waitFor(r.body.request.id);
    const replay = await api('POST', '/projects/demo/chat/messages', requestBody('hello project', p.body.manifestHash, key));
    expect(replay.status).toBe(200);
    expect(replay.body.created).toBe(false);
    expect(replay.body.request.id).toBe(r.body.request.id);
    expect(fake?.calls).toBe(1);

    const conflict = await api('POST', '/projects/demo/chat/messages', requestBody('different request', p.body.manifestHash, key));
    expect(conflict.status).toBe(409);
    expect(fake?.calls).toBe(1);
    expect((await api('GET', '/projects/demo/chat')).body.messages).toHaveLength(2);
  });

  it('a stale preview hash cannot authorize a different message; refusal is durable and sends no GPT request', async () => {
    await start();
    const p = await preview('message one');
    expect(p.status).toBe(200);
    const stale = await api('POST', '/projects/demo/chat/messages', requestBody('message two', p.body.manifestHash));
    expect(stale.status).toBe(409);
    expect(fake?.calls).toBe(0);

    const refused = await api('POST', '/projects/demo/chat/messages', requestBody('message one', p.body.manifestHash, requestKey(), false));
    expect(refused.status).toBe(202);
    expect(refused.body.request.status).toBe('BLOCKED');
    expect(fake?.calls).toBe(0);
    const history = await api('GET', '/projects/demo/chat');
    expect(history.body.messages).toHaveLength(1);
    expect(history.body.requests[0].status).toBe('BLOCKED');
  });

  it('GPT disabled blocks a confirmed send, without generating any fake answer', async () => {
    await start(true);
    const { r } = await send('can you respond?');
    expect(r.status).toBe(202);
    expect(r.body.request.status).toBe('BLOCKED');
    expect(r.body.request.blockReason).toBe('GPT_DISABLED');
    expect(fake?.calls).toBe(0);
    const history = await api('GET', '/projects/demo/chat');
    expect(history.body.messages).toHaveLength(1);
    expect(history.body.messages[0].role).toBe('human');
  });
  it('creates and approves an immutable plan, never creates Tasks or Runs, and persists across restart', async () => {
    const d = await start();
    const text = '개발 계획 작성';
    const fields = { text, intent: 'PLAN', contextFiles: ['src/app.txt'] };
    const p = await api('POST','/projects/demo/chat/preview',fields);
    expect(p.status).toBe(200);
    expect(p.body.plannerPayload).toContain('line 1');
    expect(p.body.plannerPayload).not.toContain('PLACEHOLDER=1');
    expect(fake?.calls).toBe(0);
    const denied = await api('POST','/projects/demo/chat/messages',{...requestBody(text,p.body.manifestHash),intent:'CHAT'});
    expect(denied.status).toBe(409);
    const r = await api('POST','/projects/demo/chat/messages',{...requestBody(text,p.body.manifestHash),...fields});
    expect(r.status).toBe(202);
    expect((await d.projectChat.waitFor(r.body.request.id)).status).toBe('COMPLETED');
    const thread = await api('GET','/projects/demo/chat');
    expect(thread.body.plans).toHaveLength(1);
    const plan = thread.body.plans[0];
    expect(plan.status).toBe('DRAFT');
    expect(plan.provider).toBe('fake');
    const url = `/projects/demo/plans/${plan.id}/approve`;
    expect((await api('POST',url,{hash:plan.hash,confirm:false,actor:'dashboard'})).status).toBe(400);
    expect((await api('POST',url,{hash:'0'.repeat(64),confirm:true,actor:'dashboard'})).status).toBe(409);
    const approved = await api('POST',url,{hash:plan.hash,confirm:true,actor:'dashboard'});
    expect(approved.status).toBe(200);
    expect(approved.body.plan.status).toBe('APPROVED');
    expect(d.store.tasks.list({projectId:'demo'})).toHaveLength(0);
    expect(d.store.runs.list({projectId:'demo'})).toHaveLength(0);
    expect(fake?.calls).toBe(1);
    await d.stop(); daemon = undefined; await start();
    expect((await api('GET','/projects/demo/chat')).body.plans[0]).toEqual(approved.body.plan);
    expect(fake?.calls).toBe(0);
  });

  it('refuses protected context and blocks a plan while GPT is disabled', async () => {
    await start(true);
    const bad = await api('POST','/projects/demo/chat/preview',{text:'plan',intent:'PLAN',contextFiles:['.env']});
    expect(bad.status).toBe(400);
    const fields = {text:'plan',intent:'PLAN'};
    const p = await api('POST','/projects/demo/chat/preview',fields);
    expect(p.status).toBe(200);
    const r = await api('POST','/projects/demo/chat/messages',{...requestBody(fields.text,p.body.manifestHash),...fields});
    expect(r.body.request.status).toBe('BLOCKED');
    expect(fake?.calls).toBe(0);
    expect((await api('GET','/projects/demo/chat')).body.plans).toHaveLength(0);
  });

  it('rejects stale plans after the base moves without calling a model again', async () => {
    const d = await start();
    const fields = {text:'plan',intent:'PLAN'};
    const p = await api('POST','/projects/demo/chat/preview',fields);
    const r = await api('POST','/projects/demo/chat/messages',{...requestBody(fields.text,p.body.manifestHash),...fields});
    expect((await d.projectChat.waitFor(r.body.request.id)).status).toBe('COMPLETED');
    const plan = (await api('GET','/projects/demo/chat')).body.plans[0];
    gitIn(home!.repo,'commit','--allow-empty','-m','base changed');
    const result = await api('POST',`/projects/demo/plans/${plan.id}/approve`,{hash:plan.hash,confirm:true,actor:'dashboard'});
    expect(result.status).toBe(409);
    expect(fake?.calls).toBe(1);
  });

});
