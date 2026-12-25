/**
 * The contract with the server: every request of the commands has a route in the
 * gateway, in sy-core or in both. The routes are read from the sources of both
 * servers, the requests from the command lines below. (The same for the MCP tools:
 * packages/mcp/src/__integration__/core-contract.test.ts.)
 */
import { globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Command } from '../router.js';
import { runCommand } from './run-command.js';
import { fakeTerminal, restoreTerminal } from './terminal.js';

/** Calls that sy-core does not serve. Take a line out when sy-core gets the route. */
const GATEWAY_ONLY = [
  'GET /api/v1/brain/audit/health',
  'GET /api/v1/brain/audit/reports',
  'GET /api/v1/brain/audit/reports/*',
  'GET /api/v1/brain/audit/schedule',
  'GET /api/v1/soul/personalities/*/distill',
  'GET /api/v1/soul/personalities/*/distill/diff',
  'GET /api/v1/soul/personalities/*/drift',
  'GET /api/v1/soul/personalities/*/export',
  'GET /api/v1/soul/personalities/*/versions',
  'GET /api/v1/soul/personalities/*/versions/*/diff/*',
  'GET /api/v1/soul/prompt/preview',
  'GET /health/deep',
  'POST /api/v1/brain/audit/reports/*/approve',
  'POST /api/v1/brain/audit/run',
  'POST /api/v1/brain/documents/upload',
  'POST /api/v1/soul/personalities/*/versions/*/rollback',
  'POST /api/v1/soul/personalities/*/versions/tag',
  'PUT /api/v1/brain/audit/schedule',
];
/** Calls that the gateway does not serve: these commands do not work in the released binary. */
const SY_CORE_ONLY: string[] = [];
/**
 * Calls whose routes the gateway has in its sources, but registers nowhere: the released
 * binary answers them with a 404. Take a line out when the gateway registers the route.
 */
const NOT_REGISTERED = [
  'DELETE /api/v1/agent-replay/traces/*',
  'GET /api/v1/agent-replay/diff',
  'GET /api/v1/agent-replay/traces',
  'GET /api/v1/agent-replay/traces/*',
  'GET /api/v1/agent-replay/traces/*/chain',
  'GET /api/v1/agent-replay/traces/*/summary',
  'GET /api/v1/chaos/experiments',
  'GET /api/v1/chaos/experiments/*',
  'GET /api/v1/chaos/experiments/*/results',
  'GET /api/v1/chaos/status',
  'GET /api/v1/federated/participants',
  'GET /api/v1/federated/sessions',
  'GET /api/v1/federated/sessions/*',
  'GET /api/v1/federated/sessions/*/rounds',
  'GET /api/v1/iac/deployments',
  'GET /api/v1/iac/repo',
  'GET /api/v1/iac/templates',
  'GET /api/v1/iac/templates/*',
  'GET /api/v1/policy-as-code/bundles',
  'GET /api/v1/policy-as-code/bundles/*',
  'GET /api/v1/policy-as-code/deployments',
  'POST /api/v1/chaos/experiments/*/abort',
  'POST /api/v1/chaos/experiments/*/run',
  'POST /api/v1/federated/sessions/*/cancel',
  'POST /api/v1/federated/sessions/*/pause',
  'POST /api/v1/federated/sessions/*/resume',
  'POST /api/v1/iac/sync',
  'POST /api/v1/iac/validate',
  'POST /api/v1/policy-as-code/bundles/*/deploy',
  'POST /api/v1/policy-as-code/evaluate',
  'POST /api/v1/policy-as-code/rollback',
  'POST /api/v1/policy-as-code/sync',
];

// ─── Command lines ───────────────────────────────────────────────────────────

/** In every ID, name and text that a command gets, and in what the server answers. */
const MARK = 'zz1';

/** The command lines that make requests, by command: together they make every request. */
const LINES: Record<string, string[]> = {
  a2a: [
    'peers',
    'add --peer-url http://zz1',
    'remove zz1',
    'trust zz1 --level trusted',
    'discover',
    'delegate --peer zz1 --task zz1',
    'messages',
  ],
  agent: ['register --parent http://localhost'],
  agents: ['status', 'enable a2a'],
  alert: ['rules', 'show zz1', 'test zz1', 'delete zz1'],
  athi: ['list', 'show zz1', 'create --title zz1 --actor insider', 'matrix', 'summary'],
  audit: ['reports', 'show zz1', 'run', 'schedule', 'health', 'approve zz1'],
  'break-glass': ['--key zz1', 'rotate'],
  browser: ['list', 'stats', 'config', 'session zz1'],
  chaos: ['list', 'show zz1', 'run zz1', 'abort zz1', 'results zz1', 'status'],
  chat: ['zz1', '-p zz1 --strategy zz1 zz1', '-p zz1 --dry-run zz1'],
  config: ['get', 'set external_url https://zz1.test'],
  crew: [
    'list',
    'show zz1',
    'import zz1.yaml',
    'export zz1',
    'run zz1 zz1',
    'wf:versions zz1',
    'wf:tag zz1 zz1',
    'wf:rollback zz1 zz1',
    'wf:drift zz1',
  ],
  dlp: ['classifications', 'scan zz1.txt', 'policies', 'egress', 'anomalies', 'watermark zz1.txt'],
  execute: ['run --runtime node --code zz1', 'sessions', 'history', 'approve zz1', 'reject zz1'],
  extension: ['list', 'hooks', 'webhooks', 'discover', 'remove zz1'],
  federated: [
    'sessions',
    'show zz1',
    'pause zz1',
    'resume zz1',
    'cancel zz1',
    'participants',
    'rounds zz1',
  ],
  guardrail: ['filters', 'toggle zz1', 'metrics', 'reset-metrics', 'test zz1'],
  health: [''],
  iac: ['templates', 'show zz1', 'sync', 'validate zz1', 'deployments', 'repo'],
  init: ['--token zz1'],
  integration: [
    'list',
    'show zz1',
    'create --platform slack --name zz1',
    'delete zz1',
    'start zz1',
    'stop zz1',
  ],
  knowledge: [
    'list',
    'ingest-url https://zz1.test',
    'ingest-file zz1.txt',
    'ingest-file zz1.pdf',
    'delete zz1',
  ],
  license: ['status', 'set zz1'],
  memory: [
    'search zz1',
    'memories',
    'knowledge',
    'stats',
    'consolidate',
    'reindex',
    'activation',
    'audit run',
    'audit history',
    'audit show zz1',
    'audit approve zz1',
    'schedule show',
    'schedule set --scope daily --cron zz1',
  ],
  model: [
    'info',
    'list',
    'switch zz1 zz1',
    'default get',
    'default set zz1 zz1',
    'default clear',
    'pull zz1',
    'rm zz1',
    'personality-fallbacks get',
    'personality-fallbacks set --personality-id zz1 zz1/zz1',
    'personality-fallbacks clear --personality-id zz1',
  ],
  multimodal: [
    'config',
    'jobs',
    'vision-analyze zz1.png',
    'speak zz1 --output zz1.mp3',
    'transcribe zz1.wav',
    'generate zz1',
  ],
  pac: [
    'bundles',
    'show zz1',
    'sync',
    'deploy zz1',
    'deployments',
    'rollback zz1 zz1',
    'evaluate zz1',
  ],
  personality: [
    'list',
    'export zz1',
    'import zz1.json',
    'create --wizard',
    'distill zz1',
    'distill zz1 --diff',
    'history zz1',
    'tag zz1 zz1',
    'rollback zz1 zz1',
    'drift zz1',
    'diff zz1 zz1 zz1',
  ],
  policy: [
    'get',
    'set allowA2A true',
    'dynamic-tools get',
    'dynamic-tools enable',
    'dynamic-tools sandbox enable',
    'dynamic-tools personality get',
    'dynamic-tools personality enable --personality-id zz1',
  ],
  provider: [
    'list',
    'add zz1 --label zz1 --key zz1',
    'validate zz1',
    'set-default zz1',
    'costs',
    'rotate zz1 --key zz1',
  ],
  repl: [''],
  replay: ['list', 'show zz1', 'summary zz1', 'chain zz1', 'diff zz1 zz1', 'delete zz1'],
  risk: [
    'departments',
    'departments show zz1',
    'departments create --name zz1',
    'departments delete zz1',
    'register',
    'register show zz1',
    'register create --department zz1 --title zz1 --category cyber --severity low --likelihood 1 --impact 1',
    'register close zz1',
    'register delete zz1',
    'heatmap',
    'summary',
    'report zz1',
    'report executive',
    'report register --format csv',
  ],
  role: [
    'list',
    'create --name zz1 --permissions chat:read',
    'delete zz1',
    'assign --user zz1 --role zz1',
    'revoke --user zz1',
    'assignments',
  ],
  sandbox: [
    'scan zz1.txt',
    'quarantine list',
    'quarantine approve zz1',
    'quarantine delete zz1',
    'policy show',
    'threats',
    'stats',
    'config',
    'config set technology wasm',
  ],
  scraper: ['config', 'tools', 'servers'],
  skill: ['list', 'show zz1', 'install zz1', 'uninstall zz1', 'sync'],
  status: ['--profile'],
  strategy: [
    'list',
    'show zz1',
    'create --name zz1 --slug zz1 --category standard --prompt-prefix zz1',
    'delete zz1',
  ],
  tee: ['status', 'verify zz1', 'hardware'],
  tenant: ['list', 'show zz1', 'create zz1', 'delete zz1'],
  training: ['stats', 'export'],
  tui: [''],
  workflow: [
    'list',
    'show zz1',
    'run zz1',
    'runs zz1',
    'run-detail zz1',
    'cancel zz1',
    'export zz1',
    'import zz1.json',
  ],
  world: [''],
};

const FILES: Record<string, string> = {
  'zz1.txt': MARK,
  'zz1.pdf': MARK,
  'zz1.png': MARK,
  'zz1.wav': MARK,
  'zz1.json': '{}',
  'zz1.yaml': 'name: zz1\nmembers:\n  - role: zz1\n    profileName: zz1\n',
};

/** What is typed next, for the commands that ask or wait for keys; null ends the input. */
type Typist = (asked: (path: string) => boolean) => string | null;
const TYPISTS: Record<string, () => Typist> = {
  // As a choice the first one, as a decision yes.
  init: () => () => '1\n',
  personality: () => () => `${MARK}\n`,
  repl: () => {
    const lines = ['health', 'config', 'integration list'];
    lines.push(...['show', 'start', 'stop', 'delete'].map((verb) => `integration ${verb} zz1`));
    return () => (lines.length > 0 ? `${lines.shift()}\n` : null);
  },
  tui: () => (asked) =>
    asked('/api/v1/chat/stream') ? '\x03' : asked('/api/v1/model/info') ? `${MARK}\r` : '',
  world: () => (asked) => (asked('/api/v1/audit') ? 'q' : ''),
};

/** What the server answers: enough for the calls that follow a first one. */
const ITEM = { id: MARK, name: MARK, enabled: true, status: 'completed', body: {} };
const ANSWER = {
  ...ITEM,
  status: 'ok',
  personality: ITEM,
  personalities: [ITEM],
  strategy: ITEM,
  team: ITEM,
  run: ITEM,
  filters: [ITEM],
};

// ─── Calls ───────────────────────────────────────────────────────────────────

interface Call {
  /** The command. */
  name: string;
  line: string;
  method: string;
  path: string;
}
const calls: Call[] = [];
const COMMANDS = join(import.meta.dirname, '../commands');
const cwd = process.cwd();
let directory: string;

async function record(name: string, line: string): Promise<void> {
  const module = (await import(`../commands/${name}.ts`)) as Record<string, unknown>;
  const command = Object.values(module).find(
    (value): value is Command => (value as Partial<Command> | null)?.name === name
  )!;
  const paths = new Set<string>();
  const { keys } = fakeTerminal();
  const type = TYPISTS[name]?.();
  const typing = setInterval(() => {
    const next = type?.((path) => paths.has(path));
    if (next) keys.write(next);
    if (next !== null) return;
    keys.end();
    clearInterval(typing);
  }, 2);
  const argv = [...line.split(' ').filter(Boolean), '--url', 'http://sy.test'];
  const running = runCommand(
    command,
    name === 'agent' ? argv.slice(0, -2) : argv,
    ({ method, path }) => {
      paths.add(path);
      // This one goes to the agent that `agent register` registers, not to the server.
      if (path !== '/.well-known/a2a-agent') calls.push({ name, line, method, path });
      return structuredClone(ANSWER);
    }
  )
    // Not every answer here has the shape that the command needs in the end.
    .catch(() => undefined);
  const late = setTimeout(15_000, undefined, { ref: false }).then(() => {
    throw new Error(`"${name} ${line}" does not end`);
  });
  try {
    await Promise.race([running, late]);
  } finally {
    clearInterval(typing);
    restoreTerminal();
  }
}

beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), 'sy-contract-'));
  for (const [file, content] of Object.entries(FILES)) {
    writeFileSync(join(directory, file), content);
  }
  vi.stubEnv('HOME', directory);
  vi.stubEnv('SECUREYEOMAN_TOKEN', undefined);
  process.chdir(directory);
  for (const [name, lines] of Object.entries(LINES)) {
    for (const line of lines) await record(name, line);
  }
}, 60_000);

afterAll(() => {
  process.chdir(cwd);
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

// ─── Routes ──────────────────────────────────────────────────────────────────

interface Route {
  method: string;
  /** Segments of the path; null for a parameter. */
  segments: (string | null)[];
}
interface GatewayRoute extends Route {
  /** Whether anything calls the function that adds the route to the server. */
  registered: boolean;
}

const REPO = join(import.meta.dirname, '../../../../..');

function sources(pattern: string): string[] {
  return globSync(pattern, { cwd: REPO }).map((file) => readFileSync(join(REPO, file), 'utf-8'));
}

const segmentsOf = (path: string, parameter: RegExp) =>
  path.split('/').map((segment) => (parameter.test(segment) ? null : segment));

/** `.route("/path/{id}", get(list).post(create))` */
function syCoreRoutes(): Route[] {
  const routes: Route[] = [];
  for (const raw of sources('crates/sy-core/src/{server.rs,routes/**/*.rs}')) {
    const source = raw.replace(/\/\/.*/g, '');
    for (const match of source.matchAll(/\.route\(\s*"([^"]+)"\s*,/g)) {
      const start = match.index + match[0].length;
      let end = start;
      for (let depth = 1; depth > 0; end++) {
        if (source[end] === '(') depth++;
        else if (source[end] === ')') depth--;
      }
      const segments = segmentsOf(match[1]!, /^\{.*\}$/);
      const methods = source.slice(start, end).matchAll(/\b(get|post|put|patch|delete)\(/g);
      for (const [, method] of methods) routes.push({ method: method!.toUpperCase(), segments });
    }
  }
  return routes;
}

/** `app.get<{ … }>('/path/:id', …)` */
function gatewayRoutes(): GatewayRoute[] {
  const call =
    /\b(?:app|fastify|server|scope|instance)\s*\.(get|post|put|patch|delete)\s*(?:<[\s\S]{0,600}?>)?\(\s*['"`](\/[^'"`]*)['"`]/g;
  const files = sources('packages/core/src/**/!(*.test).ts');
  const called = new Set(
    files.flatMap((raw) => [...raw.matchAll(/(?<!function )\b(register\w+)\(/g)].map(([, n]) => n))
  );
  return files.flatMap((raw) => {
    const prefix = /const PREFIX = '([^']+)'/.exec(raw)?.[1] ?? '';
    const own = [...raw.matchAll(/\bfunction (register\w+)/g)].map(([, name]) => name);
    const registered = own.length === 0 || own.some((name) => called.has(name));
    return [...raw.replaceAll('${PREFIX}', prefix).matchAll(call)].map(([, method, path]) => ({
      method: method!.toUpperCase(),
      segments: segmentsOf(path!, /^:/),
      registered,
    }));
  });
}

/**
 * The route that answers a call, as "GET /path/*". A route parameter may only take
 * what the user gave: `GET /runs/stats` is not served by `/runs/{id}`, although that
 * route would answer it.
 */
function findRoute(routes: Route[], { method, path }: Pick<Call, 'method' | 'path'>) {
  const segments = path.split('/').map(decodeURIComponent);
  // `init` stores the API key of a provider under the name of its variable.
  const isGiven = (segment: string) => segment.includes(MARK) || segment.endsWith('_API_KEY');
  const fits = (route: Route) =>
    route.method === method &&
    route.segments.length === segments.length &&
    route.segments.every((name, i) =>
      name === null ? isGiven(segments[i]!) : name === segments[i]
    );
  const route = routes.find(fits);
  return route && `${method} ${route.segments.map((name) => name ?? '*').join('/')}`;
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('requests of the commands', () => {
  const syCore = syCoreRoutes();
  const gateway = gatewayRoutes();
  const servedOnlyBy = (routes: Route[], others: Route[]) => {
    const only = calls.filter((call) => !findRoute(others, call));
    return [...new Set(only.map((call) => findRoute(routes, call)))].filter(Boolean).sort();
  };

  it('knows the routes of both servers', () => {
    expect(syCore.length).toBeGreaterThan(900);
    expect(gateway.length).toBeGreaterThan(900);
  });

  it('go to routes that a server has', () => {
    const lost = calls.filter((call) => !findRoute(gateway, call) && !findRoute(syCore, call));
    expect(
      lost.map(({ name, line, method, path }) => `${name} ${line}: ${method} ${path}`)
    ).toEqual([]);
  });

  it('need one of the servers only where this is listed', () => {
    expect(servedOnlyBy(gateway, syCore)).toEqual([...GATEWAY_ONLY].sort());
    expect(servedOnlyBy(syCore, gateway)).toEqual([...SY_CORE_ONLY].sort());
  });

  it('go to routes that the gateway registers, except where this is listed', () => {
    const inUse = gateway.filter((route) => route.registered);
    expect(servedOnlyBy(gateway, inUse)).toEqual([...NOT_REGISTERED].sort());
  });

  it('are all seen here', () => {
    const silent = Object.entries(LINES).flatMap(([name, lines]) =>
      lines
        .filter((line) => !calls.some((call) => call.name === name && call.line === line))
        .map((line) => `${name} ${line}`)
    );
    // A line that lacks an argument makes no request.
    expect(silent).toEqual([]);

    const unseen: string[] = [];
    for (const file of globSync('!(*.test).ts', { cwd: COMMANDS })) {
      const source = readFileSync(join(COMMANDS, file), 'utf-8');
      const seen = calls.filter(({ name }) => `${name}.ts` === file);
      const literals = source.matchAll(/['"`](?:\$\{baseUrl\})?(\/(?:api\/v1\/|health)[^'"`\s]*)/g);
      for (const [, literal] of literals) {
        const pattern = literal!
          .replace(/\?.*/, '')
          .split(/\$\{[^}]*\}/)
          .map((part) => part.replace(/[.*+?^()|[\]\\]/g, '\\$&'))
          .join('[^/]*');
        // A constant can hold the beginning of several paths.
        const path = new RegExp(`^${pattern}(/|$)`);
        if (!seen.some((call) => path.test(call.path))) unseen.push(`${file}: ${literal}`);
      }
      for (const [, method] of source.matchAll(/method: '(\w+)'/g)) {
        if (!seen.some((call) => call.method === method)) unseen.push(`${file}: ${method}`);
      }
    }
    expect(unseen).toEqual([]);
  });

  it('would not go unnoticed if nobody served them', () => {
    for (const [method, path] of [
      ['GET', '/api/v1/no/such/route'],
      ['PATCH', '/health'],
      // `/workflows/{id}` would take this for a workflow named "stats"
      ['GET', '/api/v1/workflows/stats'],
    ] as const) {
      expect(findRoute(syCore, { method, path }), path).toBeUndefined();
      expect(findRoute(gateway, { method, path }), path).toBeUndefined();
    }
    for (const routes of [syCore, gateway]) {
      expect(findRoute(routes, { method: 'GET', path: `/api/v1/workflows/${MARK}` })).toBe(
        'GET /api/v1/workflows/*'
      );
    }
  });
});
