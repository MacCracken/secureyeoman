/**
 * Workflows, swarms and schedules as the gateway puts them together, against real tables.
 * The model, GitHub and GitLab are stand-ins on this machine; code runs for real.
 */

import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ConfigSchema,
  RoleDefinitionSchema,
  type WorkflowDefinition,
  type WorkflowRun,
} from '@secureyeoman/shared';
import { actingPersonality } from '../ai/mcp-tool-selection.js';
import { CodeExecutionManager } from '../execution/manager.js';
import { ExecutionStorage } from '../execution/storage.js';
import { AuditChain, InMemoryAuditStorage } from '../logging/audit-chain.js';
import { createNoopLogger } from '../logging/logger.js';
import { AuthStorage } from '../security/auth-storage.js';
import { AuthService } from '../security/auth.js';
import { RateLimiter } from '../security/rate-limiter.js';
import { RBAC } from '../security/rbac.js';
import { getPool } from '../storage/pg-pool.js';
import { setupTestDb, teardownTestDb, truncateAllTables } from '../test-setup.js';
import type { ScheduleOwner } from '../workflow/workflow-schedules.js';
import { DelegationModule, type DelegationModuleDeps } from './delegation-module.js';

type Step = WorkflowDefinition['steps'][number];

const ADMIN: ScheduleOwner = { userId: 'admin', role: 'admin' };
const DUE = new Date('2026-03-02T09:00:00').getTime(); // a Monday
const EARLIER = DUE - 60_000;

let server: Server;
let base: string;
/** What the model answers, by the text it was asked; it never answers "wait". */
let model: (asked: string) => string | number;
let requests: { method: string; url: string; token?: string; body: Record<string, unknown> }[];
let webhooks: { url: string; body: string }[];
let audit: InMemoryAuditStorage;
let auditChain: AuditChain;
let rbac: RBAC;
let started: DelegationModule[] = [];
const realFetch = globalThis.fetch;

const mcpClient = {
  getAllTools: () => [
    { name: 'github_list_prs', serverId: 'local', serverName: 'YEOMAN MCP', description: '' },
  ],
  getSwitches: async () => ({ exposeGit: true, exposeGithub: true }),
  callTool: vi.fn(),
};
const personality = {
  id: 'p1',
  name: 'Clerk',
  body: { enabled: true } as {
    creationConfig: { workflows: boolean };
    mcpFeatures: { exposeGithub: boolean };
    resourcePolicy: { emergencyStop?: boolean };
  },
};

beforeAll(async () => {
  await setupTestDb();
  server = createServer((req, res) => {
    let text = '';
    req.on('data', (chunk) => (text += chunk));
    req.on('end', () => {
      const body = text ? JSON.parse(text) : {};
      const { method = '', url = '' } = req;
      requests.push({ method, url, token: req.headers['private-token'] as string, body });
      const answer = (status: number, json: object) =>
        res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(json));
      if (url === '/api/chat') {
        const asked = body.messages.map((m: { content: string }) => m.content).join('\n');
        const content = model(asked);
        if (content === 'wait') return;
        if (typeof content === 'number') return answer(content, { error: 'broken' });
        answer(200, { model: 'm', message: { role: 'assistant', content }, done: true });
      } else if (url.endsWith('/pipeline')) answer(201, { id: 7, web_url: `${base}/pipelines/7` });
      else if (url.endsWith('/pipelines/7')) answer(200, { status: 'success' });
      else answer(404, {});
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  await teardownTestDb();
});

beforeEach(async () => {
  await truncateAllTables();
  // As the migrations add it
  await getPool().query(
    `INSERT INTO agents.profiles (id, name, system_prompt, is_builtin)
     VALUES ('builtin-reviewer', 'Reviewer', 'You review.', true)`
  );
  model = () => 'done';
  requests = [];
  webhooks = [];
  audit = new InMemoryAuditStorage();
  auditChain = new AuditChain({ storage: audit, signingKey: 'k'.repeat(40) });
  await auditChain.initialize();
  rbac = new RBAC();
  mcpClient.callTool.mockReset().mockResolvedValue({ content: [{ type: 'text', text: '[]' }] });
  personality.body.creationConfig = { workflows: true };
  personality.body.mcpFeatures = { exposeGithub: true };
  personality.body.resourcePolicy = {};
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (!url.startsWith('https://hooks.example/')) return realFetch(url, init);
    webhooks.push({ url, body: String(init?.body) });
    return new Response('ok');
  });
});

afterEach(async () => {
  for (const module of started) await module.cleanup();
  started = [];
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

/** A gateway on the database of the test. */
async function gateway(security: object = {}, execution: object = {}) {
  const config = ConfigSchema.parse({
    model: { provider: 'ollama', model: 'm', baseUrl: base, maxRetries: 0 },
    security: { allowSubAgents: true, allowWorkflows: true, ...security },
    execution: { enabled: true, approvalPolicy: 'none', ...execution },
    delegation: { enabled: true },
  });
  const logger = createNoopLogger();
  const auth = new AuthService(
    {
      tokenSecret: 't'.repeat(40),
      tokenExpirySeconds: 60,
      refreshTokenExpirySeconds: 60,
      adminPassword: 'x',
    },
    {
      storage: new AuthStorage(),
      auditChain,
      rbac,
      rateLimiter: new RateLimiter({ defaultWindowMs: 60_000, defaultMaxRequests: 100 }),
      logger,
    }
  );
  const executionManager = new CodeExecutionManager(config.execution, {
    storage: new ExecutionStorage(),
    logger,
    auditChain,
    isAllowed: () => config.security.allowExecution,
  });
  const module = new DelegationModule({
    getAuditChain: () => auditChain,
    getMcpClientManager: () => mcpClient,
    getBrainManager: () => null,
    getTrainingMod: () => null,
    getAlertManager: () => null,
    getMarketplaceManager: () => null,
    getSoulManager: () => ({
      getPersonality: async (id: string) => (id === 'p1' ? personality : null),
      getActivePersonality: async () => null,
    }),
    getAuthService: () => auth,
    getExecutionManager: () => executionManager,
  } as unknown as DelegationModuleDeps);
  await module.init({ config, logger });
  await module.boot();
  started.push(module);
  return {
    config,
    workflows: module.getWorkflowManager()!,
    swarms: module.getSwarmManager()!,
    /** What the timer does each time. */
    check: (now: number) => module.getWorkflowManager()!['schedules']!.check(now),
  };
}

function step(id: string, type: string, config: object, more: Partial<Step> = {}): Step {
  return { id, name: id, type, config, dependsOn: [], onError: 'fail', ...more } as Step;
}

function definition(steps: Step[], cron?: string, input?: object) {
  return {
    name: 'mine',
    steps,
    edges: [],
    triggers: cron ? [{ type: 'schedule' as const, config: { cron, input } }] : [],
    isEnabled: true,
    version: 1,
    createdBy: 'system',
    autonomyLevel: 'L2' as const,
  };
}

type Workflows = Awaited<ReturnType<typeof gateway>>['workflows'];

const until = <T>(check: () => T | Promise<T>) =>
  vi.waitFor(check, { timeout: 15_000, interval: 25 });

async function ended(workflows: Workflows, runId: string): Promise<WorkflowRun> {
  return until(async () => {
    const run = await workflows.getRun(runId);
    expect(['pending', 'running']).not.toContain(run?.status);
    return run!;
  });
}

async function runTemplate(workflows: Workflows, name: string, input: object) {
  const { definitions } = await workflows.listDefinitions({ limit: 100 });
  const { id } = definitions.find((d) => d.name === name)!;
  const run = await workflows.triggerRun(id, input as Record<string, unknown>);
  return ended(workflows, run.id);
}

async function stepsOf(workflows: Workflows, runId: string) {
  const { stepRuns } = (await workflows.getRun(runId))!;
  return Object.fromEntries(stepRuns!.map(({ stepId, status }) => [stepId, status]));
}

describe('the built-in profiles', () => {
  const prompt = async (name: string) =>
    (await getPool().query('SELECT system_prompt FROM agents.profiles WHERE name = $1', [name]))
      .rows;

  it('leave a profile of the same name alone, and the gateway starts with workflows', async () => {
    await getPool().query(
      `INSERT INTO agents.profiles (id, name, system_prompt) VALUES ('mine', 'coder', 'Mine.')`
    );
    expect((await gateway()).workflows).not.toBeNull();
    expect(await prompt('coder')).toEqual([{ system_prompt: 'Mine.' }]);
    expect(await prompt('vision-analyst')).toHaveLength(1);
  });

  it('are added once when gateways start together, and updated at the next start', async () => {
    const together = await Promise.all(Array.from({ length: 4 }, () => gateway()));
    expect(together.map(({ workflows }) => workflows)).not.toContain(null);

    await getPool().query(`UPDATE agents.profiles SET system_prompt = 'Old' WHERE is_builtin`);
    await gateway();
    const [coder, ...more] = await prompt('coder');
    expect(more).toEqual([]);
    expect(coder.system_prompt).not.toBe('Old');
  });
});

describe('the built-in teams and swarm templates', () => {
  const rows = async (sql: string) => (await getPool().query(sql)).rows;

  it('are added once when gateways start together, the teams as the migration does', async () => {
    await Promise.all(Array.from({ length: 4 }, () => gateway()));
    expect(await rows('SELECT id FROM agents.teams ORDER BY id')).toEqual([
      { id: 'builtin-full-stack' },
      { id: 'builtin-research' },
      { id: 'builtin-security-audit' },
    ]);
    expect(await rows('SELECT id FROM agents.swarm_templates')).toHaveLength(5);
  });

  it('leave a swarm template of the same name alone, and the others are added', async () => {
    await getPool().query(
      `INSERT INTO agents.swarm_templates (id, name, description, strategy)
       VALUES ('mine', 'research-and-code', 'Mine.', 'parallel')`
    );
    await gateway();
    const templates = await rows('SELECT id, name, description FROM agents.swarm_templates');
    expect(templates).toHaveLength(5);
    expect(templates.filter(({ name }) => name === 'research-and-code')).toEqual([
      { id: 'mine', name: 'research-and-code', description: 'Mine.' },
    ]);
  });
});

describe('the built-in workflows', () => {
  it.each([
    ['PASS', 'notify-pass', 'notify-fail', 'passed'],
    ['FAIL', 'notify-fail', 'notify-pass', 'failed'],
  ])(
    'code-review-webhook tells the webhook one result, here %s',
    async (verdict, taken, notTaken, status) => {
      const review = 'It says "x"\nand y';
      model = (asked) => (asked.includes('exactly one word') ? verdict : review);
      const { workflows } = await gateway();
      const run = await runTemplate(workflows, 'code-review-webhook', {
        code: 'x = 1',
        prTitle: 'Set x',
        webhookUrl: 'https://hooks.example/review',
      });
      expect(run).toMatchObject({ status: 'completed', error: null });
      expect(await stepsOf(workflows, run.id)).toMatchObject({
        review: 'completed',
        [taken]: 'completed',
        [notTaken]: 'skipped',
      });
      expect(webhooks.map(({ body }) => JSON.parse(body))).toEqual([
        { status, pr: 'Set x', review },
      ]);
    }
  );

  it('daily-pr-digest asks the tool, and sends JSON whatever the agent writes', async () => {
    mcpClient.callTool.mockResolvedValue({
      content: [{ type: 'text', text: '[{"title":"Fix the door"}]' }],
    });
    const digest = '# Digest\n"Fix the door" waits';
    model = (asked) => (asked.includes('Fix the door') ? digest : 'nothing to tell');
    const { workflows } = await gateway();
    const run = await runTemplate(workflows, 'daily-pr-digest', {
      owner: 'o',
      repo: 'r',
      webhookUrl: 'https://hooks.example/digest',
    });
    expect(run).toMatchObject({ status: 'completed', error: null });
    expect(mcpClient.callTool).toHaveBeenCalledWith('local', 'github_list_prs', {
      owner: 'o',
      repo: 'r',
      state: 'open',
    });
    expect(webhooks.map(({ body }) => JSON.parse(body))).toEqual([{ digest, repo: 'o/r' }]);
  });

  it('scheduled-data-pipeline runs its script', async () => {
    const { workflows } = await gateway();
    const run = await runTemplate(workflows, 'scheduled-data-pipeline', {
      pipelineName: 'sales',
      date: '2026-03-02',
      transformScript: 'console.log(JSON.stringify({ total: 6 * 7 }))',
      cooldownMs: 1,
    });
    expect(run).toMatchObject({
      status: 'completed',
      output: { 'run-transform': { stdout: '{"total":42}', exitCode: 0 } },
    });
  });

  it('follow what a new release changes in them, but not what somebody changed', async () => {
    const { workflows } = await gateway();
    const { definitions } = await workflows.listDefinitions({ limit: 100 });
    const [untouched, edited] = definitions;
    await getPool().query(
      `UPDATE workflow.definitions SET steps_json = '[]' WHERE id = ANY($1::uuid[])`,
      [[untouched!.id, edited!.id]]
    );
    await workflows.updateDefinition(edited!.id, { description: 'Ours' });
    await gateway();
    expect((await workflows.getDefinition(untouched!.id))?.steps).toEqual(untouched!.steps);
    expect(await workflows.getDefinition(edited!.id)).toMatchObject({
      description: 'Ours',
      steps: [],
    });
  });
});

describe('schedules', () => {
  const hello = [step('say', 'transform', { outputTemplate: '{{input.date}} {{input.who}}' })];

  it('start a workflow once per due time, however many gateways there are', async () => {
    const gateways = await Promise.all([gateway(), gateway(), gateway()]);
    const { workflows } = gateways[0]!;
    const data = definition(hello, '0 9 * * 1-5', { who: 'Ada' });
    const { id } = await workflows.createDefinition(data, ADMIN);

    for (const minute of [EARLIER, DUE, DUE + 60_000]) {
      for (const g of gateways) g.workflows['schedules']!['checked'] = minute - 60_000;
      await Promise.all(gateways.map(({ check }) => check(minute + 1_000)));
    }

    const { runs } = await workflows.listRuns(id);
    expect(runs).toHaveLength(1);
    expect(await ended(workflows, runs[0]!.id)).toMatchObject({
      triggeredBy: 'schedule',
      status: 'completed',
      output: { say: '2026-03-02 Ada' },
    });
  });

  it.each([
    ['nobody has set it up', { owner: undefined }],
    ['it is switched off', { isEnabled: false }],
    ['the security policy forbids workflows', { allowWorkflows: false }],
  ])('start nothing when %s', async (_name, how) => {
    const { owner = ADMIN, isEnabled = true, allowWorkflows = true } = how as Record<string, never>;
    const { workflows, check } = await gateway({ allowWorkflows });
    const { id } = await workflows.createDefinition(
      { ...definition(hello, '* * * * *'), isEnabled },
      'owner' in how ? undefined : owner
    );
    await check(Date.now() + 120_000);
    expect((await workflows.listRuns(id)).total).toBe(0);
  });

  it('run no steps with the rights of who saved others before', async () => {
    const { workflows, check } = await gateway();
    const { id } = await workflows.createDefinition(definition(hello, '* * * * *'), ADMIN);
    const steps = [step('other', 'transform', { outputTemplate: 'x' })];

    // The database takes no such name, so nothing at all is saved
    await expect(workflows.updateDefinition(id, { steps }, { userId: '\0' })).rejects.toThrow();
    expect((await workflows.getDefinition(id))!.steps[0]!.id).toBe('say');

    // As the community sync does it
    await workflows.updateDefinition(id, { steps });
    await check(Date.now() + 120_000);
    expect((await workflows.listRuns(id)).total).toBe(0);
  });

  it('use the rights that whoever set it up has now', async () => {
    const { workflows, check } = await gateway();
    const users = new AuthStorage();
    const user = await users.createUser({ email: 'ada@example.com' });
    rbac.defineRole(
      RoleDefinitionSchema.parse({
        id: 'role_builder',
        name: 'builder',
        permissions: [{ resource: 'workflows', actions: ['write'] }],
      })
    );
    const { id } = await workflows.createDefinition(definition(hello, '* * * * *'), {
      userId: user.id,
      role: 'builder',
    });
    let now = Date.now();
    const next = async () => {
      await check((now += 60_000));
      const { runs } = await workflows.listRuns(id);
      return ended(workflows, runs[0]!.id);
    };

    expect(await next()).toMatchObject({ status: 'completed' });

    await rbac.assignUserRole(user.id, 'role_viewer', 'admin');
    expect(await next()).toMatchObject({
      status: 'failed',
      error: 'Not started: The role viewer does not allow it',
    });

    await rbac.revokeUserRole(user.id);
    await getPool().query('UPDATE auth.users SET id = $1 WHERE id = $2', ['gone', user.id]);
    expect(await next()).toMatchObject({
      status: 'failed',
      error: 'Not started: This account does not exist',
    });
    expect((await workflows.listRuns(id)).total).toBe(3);
  });

  it('act as the personality that set it up, while it may start workflows', async () => {
    const { workflows, check } = await gateway();
    const seen: (string | undefined)[] = [];
    mcpClient.callTool.mockImplementation(async () => {
      seen.push(actingPersonality.getStore()?.id);
      return { content: [{ type: 'text', text: 'ok' }] };
    });
    const { id } = await workflows.createDefinition(
      definition([step('list', 'tool', { toolName: 'github_list_prs' })], '* * * * *'),
      { personalityId: 'p1' }
    );
    let now = Date.now();
    const next = async () => {
      await check((now += 60_000));
      const { runs } = await workflows.listRuns(id);
      return ended(workflows, runs[0]!.id);
    };

    expect(await next()).toMatchObject({ status: 'completed' });
    personality.body.mcpFeatures = { exposeGithub: false };
    expect(await next()).toMatchObject({
      error: expect.stringContaining('switched off for the personality'),
    });
    personality.body.resourcePolicy = { emergencyStop: true };
    expect(await next()).toMatchObject({ error: expect.stringContaining('Emergency stop') });
    personality.body.resourcePolicy = {};
    personality.body.creationConfig = { workflows: false };
    expect(await next()).toMatchObject({ error: expect.stringContaining('may not start') });
    expect(seen).toEqual(['p1']);
  });
});

describe('cancelling', () => {
  it('ends the code that a workflow runs, and starts no further step', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cancel-'));
    try {
      const { workflows } = await gateway({}, { allowedRuntimes: ['shell'] });
      const code = `touch ${dir}/began; sleep 2; touch ${dir}/finished`;
      const { id } = await workflows.createDefinition(
        definition([
          step('code', 'code_execution', { runtime: 'shell', code }, { onError: 'continue' }),
          step('after', 'transform', { outputTemplate: 'x' }, { dependsOn: ['code'] }),
        ])
      );
      const run = await workflows.triggerRun(id);
      await until(() => expect(existsSync(`${dir}/began`)).toBe(true));

      expect(await workflows.cancelRun(run.id)).toMatchObject({ status: 'cancelled' });
      await until(async () => expect(await stepsOf(workflows, run.id)).toEqual({ code: 'failed' }));
      await new Promise((done) => setTimeout(done, 2_200));
      expect(existsSync(`${dir}/finished`)).toBe(false);
      expect(await workflows.getRun(run.id)).toMatchObject({ status: 'cancelled', output: null });
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it('ends the members of a swarm', async () => {
    model = () => 'wait';
    const { swarms } = await gateway();
    const running = swarms.executeSwarm({ templateId: 'code-review', task: 'x' });
    await until(() => expect(requests).toHaveLength(1));
    const { runs } = await swarms.listSwarmRuns();

    await swarms.cancelSwarm(runs[0]!.id);
    expect(await running).toMatchObject({ status: 'cancelled' });
    expect(requests).toHaveLength(1);
    const { rows } = await getPool().query('SELECT status FROM agents.delegations');
    expect(rows).toEqual([{ status: 'cancelled' }]);
  });
});

describe('swarms', () => {
  it('find the built-in profile "Reviewer" under the name "reviewer"', async () => {
    model = (asked) => (asked.includes('You review.') ? 'reviewed' : 'coded');
    const { swarms } = await gateway();
    const run = await swarms.executeSwarm({ templateId: 'code-review', task: 'Set x' });
    expect(run).toMatchObject({ status: 'completed', result: 'reviewed', error: null });
    expect(run.members?.map(({ status }) => status)).toEqual(['completed', 'completed']);
  });

  it('fail with the first member that fails', async () => {
    model = () => 500;
    const { swarms } = await gateway();
    const run = await swarms.executeSwarm({ templateId: 'code-review', task: 'Set x' });
    expect(run.status).toBe('failed');
    expect(run.error).toMatch(/^coder: /);
    expect(requests).toHaveLength(1);
  });
});

describe('what the gateway hands to the engine', () => {
  it('records an output that does not fit its schema', async () => {
    const { workflows } = await gateway();
    const { id } = await workflows.createDefinition(
      definition([
        step('typed', 'transform', { outputTemplate: 'text', outputSchema: { type: 'object' } }),
      ])
    );
    const run = await workflows.triggerRun(id);
    expect(await ended(workflows, run.id)).toMatchObject({ status: 'completed' });
    const { entries } = await audit.query({});
    expect(entries).toContainEqual(
      expect.objectContaining({
        event: 'step_output_schema_violation',
        metadata: expect.objectContaining({ stepId: 'typed' }),
      })
    );
  });

  it('starts a job at a GitLab server of your own and waits for it', async () => {
    vi.stubEnv('GITLAB_URL', base);
    vi.stubEnv('GITLAB_TOKEN', 'stand-in');
    const { workflows } = await gateway();
    const { id } = await workflows.createDefinition(
      definition([
        step('start', 'ci_trigger', { provider: 'gitlab', projectId: '5', ref: 'main' }),
        step(
          'wait',
          'ci_wait',
          { provider: 'gitlab', projectId: '5', runId: '{{steps.start.output.runId}}' },
          { dependsOn: ['start'] }
        ),
      ])
    );
    const run = await workflows.triggerRun(id);
    expect(await ended(workflows, run.id)).toMatchObject({
      status: 'completed',
      output: { wait: { runId: '7' } },
    });
    expect(requests.map(({ method, url, token }) => [method, url, token])).toEqual([
      ['POST', '/api/v4/projects/5/pipeline', 'stand-in'],
      ['GET', '/api/v4/projects/5/pipelines/7', 'stand-in'],
    ]);
  });

  it.each([
    ['security.allowExecution', { allowExecution: false }, {}, 'allowExecution'],
    ['execution.enabled', {}, { enabled: false }, 'disabled'],
    ['the runtimes', {}, { allowedRuntimes: ['shell'] }, 'not allowed'],
    ['an approval', {}, { approvalPolicy: 'first-time' }, 'Approve the request'],
  ])('runs no code without %s', async (_name, security, execution, error) => {
    const { workflows } = await gateway(security, execution);
    const { id } = await workflows.createDefinition(
      definition([step('code', 'code_execution', { runtime: 'node', code: '1' })])
    );
    const run = await workflows.triggerRun(id);
    expect(await ended(workflows, run.id)).toMatchObject({
      status: 'failed',
      error: expect.stringContaining(error),
    });
  });

  it('runs code beside the gateway, without its secrets', async () => {
    vi.stubEnv('MY_SECRET', 'secret-of-the-gateway');
    const { workflows } = await gateway({}, { allowedRuntimes: ['node', 'python', 'shell'] });
    const code = {
      node: 'setTimeout(() => console.log("node", process.env.MY_SECRET), 300)',
      python: 'import os\nprint("python", os.environ.get("MY_SECRET"))',
      shell: 'echo shell $MY_SECRET',
    };
    const { id } = await workflows.createDefinition(
      definition([
        ...Object.entries(code).map(([runtime, code]) =>
          step(runtime, 'code_execution', { runtime, code })
        ),
        step('command', 'agent', { deterministic: true, command: 'echo $MY_SECRET *' }),
        step('slow', 'code_execution', {
          runtime: 'node',
          code: 'setInterval(() => {}, 1000)',
          timeoutMs: 1_000,
        }),
      ])
    );
    let ticks = 0;
    const ticker = setInterval(() => ticks++, 10);
    const run = await workflows.triggerRun(id);
    const { output, status } = await ended(workflows, run.id);
    clearInterval(ticker);
    expect(status).toBe('completed');
    expect(output).toMatchObject({
      node: { stdout: 'node undefined', exitCode: 0 },
      python: { stdout: 'python None', exitCode: 0 },
      shell: { stdout: 'shell', exitCode: 0 },
      command: '$MY_SECRET *\n',
    });
    expect(output!.slow).not.toMatchObject({ exitCode: 0 });
    // The gateway went on working meanwhile
    expect(ticks).toBeGreaterThan(20);
  });
});
