/**
 * The contract with core: every request this package sends to core has a route
 * there. The routes are read from the sources of both cores, the requests from
 * calls of every tool, resource and prompt with arguments made from its schema.
 */
import { globSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { McpServiceConfigSchema, type McpServiceConfig } from '@secureyeoman/shared';
import { enrichConfigWithSecrets } from '../config/config.js';
import { CoreApiClient } from '../core-client.js';
import { createAuditLogger } from '../middleware/audit-logger.js';
import { registerAllPrompts } from '../prompts/index.js';
import { registerAllResources } from '../resources/index.js';
import { McpServiceServer } from '../server.js';
import { connect, passThrough } from '../test-support/fake-core.js';
import { registerAllTools } from '../tools/index.js';
import { registerWebTools } from '../tools/web-tools.js';

/**
 * Calls that sy-core does not serve: these tools work only with the TypeScript
 * gateway, and say so on sy-core. Take a line out when sy-core gets the route.
 */
const GATEWAY_ONLY = [
  'DELETE /api/v1/integrations/gdrive/files/*',
  'GET /api/v1/brain/associations/*',
  'GET /api/v1/desktop/clipboard',
  'GET /api/v1/desktop/displays',
  'GET /api/v1/desktop/windows',
  'GET /api/v1/diagnostics/ping-integrations',
  'GET /api/v1/integrations/gdocs/documents/*',
  'GET /api/v1/integrations/gdrive/files',
  'GET /api/v1/integrations/gdrive/files/*',
  'GET /api/v1/integrations/gdrive/files/search',
  'GET /api/v1/integrations/gsheets/spreadsheets/*',
  'GET /api/v1/integrations/gsheets/spreadsheets/*/values',
  'GET /api/v1/responsible-ai/provenance',
  'GET /api/v1/responsible-ai/provenance/summary/*',
  'GET /api/v1/responsible-ai/provenance/user/*',
  'GET /api/v1/soul/prompt/preview',
  'GET /api/v1/terminal/tech-stack',
  'POST /api/v1/ai/batch',
  'POST /api/v1/ai/warmup',
  'POST /api/v1/brain/documents/analyze',
  'POST /api/v1/brain/documents/extract',
  'POST /api/v1/brain/documents/extract-pages',
  'POST /api/v1/brain/documents/extract-tables',
  'POST /api/v1/brain/documents/form-fields',
  'POST /api/v1/brain/documents/upload',
  'POST /api/v1/desktop/camera',
  'POST /api/v1/desktop/clipboard',
  'POST /api/v1/desktop/input/sequence',
  'POST /api/v1/desktop/keyboard/key',
  'POST /api/v1/desktop/keyboard/type',
  'POST /api/v1/desktop/mouse/click',
  'POST /api/v1/desktop/mouse/move',
  'POST /api/v1/desktop/mouse/scroll',
  'POST /api/v1/desktop/screenshot',
  'POST /api/v1/desktop/window/focus',
  'POST /api/v1/desktop/window/resize',
  'POST /api/v1/edge/deployments',
  'POST /api/v1/edge/nodes/*/update',
  'POST /api/v1/integrations/gdocs/documents',
  'POST /api/v1/integrations/gdrive/files',
  'POST /api/v1/integrations/gdrive/files/*/share',
  'POST /api/v1/integrations/gdrive/folders',
  'POST /api/v1/integrations/gsheets/spreadsheets',
  'POST /api/v1/integrations/gsheets/spreadsheets/*/values/append',
  'POST /api/v1/multimodal/audio/speak',
  'POST /api/v1/multimodal/audio/transcribe',
  'POST /api/v1/multimodal/image/generate',
  'POST /api/v1/multimodal/vision/analyze',
  'POST /api/v1/responsible-ai/cohort-analysis',
  'POST /api/v1/responsible-ai/fairness',
  'POST /api/v1/responsible-ai/shap',
  'POST /api/v1/tasks',
  'POST /api/v1/terminal/execute',
  'POST /api/v1/training/dataset-refresh/jobs',
  'POST /api/v1/training/finetune/jobs',
  'POST /api/v1/training/finetune/jobs/*/resume',
  'POST /api/v1/training/hyperparam/searches',
  'POST /api/v1/training/hyperparam/searches/*/start',
  'POST /api/v1/training/online-updates',
  'POST /api/v1/video/stream/start',
  'PUT /api/v1/integrations/gsheets/spreadsheets/*/values',
];

/** Calls that no core serves yet. The tools are off by default, and say so when they are called. */
const NOBODY_SERVES = [
  'eval_run_scenario: POST /api/v1/eval/scenarios/*/run',
  'eval_run_suite: POST /api/v1/eval/suites/*/run',
];

/** Where core calls this service. */
const OWN_ROUTE = '/api/v1/internal/tool-call';
/** Sources that name `/api/v1/` routes of other services. */
const OTHER_SERVICES = ['tools/agnostic-tools.ts', 'tools/delta-tools.ts', 'tools/shruti-tools.ts'];

// ─── Routes ──────────────────────────────────────────────────────────────────

interface Route {
  method: string;
  /** Segments of the path; null for a parameter. */
  segments: (string | null)[];
}

const REPO = join(import.meta.dirname, '../../../..');
const SRC = join(import.meta.dirname, '..');

function sources(pattern: string): string[] {
  return globSync(pattern, { cwd: REPO }).map((file) => readFileSync(join(REPO, file), 'utf-8'));
}

const segmentsOf = (path: string, parameter: RegExp) =>
  path.split('/').map((segment) => (parameter.test(segment) ? null : segment));

/** `.route("/path/{id}", get(list).post(create))`, without handlers that only answer 501 */
function rustRoutes(): Route[] {
  const routes: Route[] = [];
  for (const raw of sources('crates/sy-core/src/{server.rs,routes/**/*.rs}')) {
    const source = raw.replace(/\/\/.*/g, '');
    const unserved = new Set(
      [...source.matchAll(/async fn (\w+)\([^)]*\) -> \w+ \{\s*not_implemented\(/g)].map(
        ([, name]) => name!
      )
    );
    for (const match of source.matchAll(/\.route\(\s*"([^"]+)"\s*,/g)) {
      const start = match.index + match[0].length;
      let end = start;
      for (let depth = 1; depth > 0; end++) {
        if (source[end] === '(') depth++;
        else if (source[end] === ')') depth--;
      }
      const segments = segmentsOf(match[1]!, /^\{.*\}$/);
      for (const [, method, handler] of source
        .slice(start, end)
        .matchAll(/\b(get|post|put|patch|delete)\(\s*(\w+)?/g)) {
        if (handler && unserved.has(handler)) continue;
        routes.push({ method: method!.toUpperCase(), segments });
      }
    }
  }
  return routes;
}

/** `app.get<{ … }>('/path/:id', …)` */
function gatewayRoutes(): Route[] {
  const call =
    /\b(?:app|fastify|server|scope|instance)\s*\.(get|post|put|patch|delete)\s*(?:<[\s\S]{0,600}?>)?\(\s*['"`](\/[^'"`]*)['"`]/g;
  const files = sources('packages/core/src/**/!(*.test).ts');
  const called = new Set(
    files.flatMap((raw) => [...raw.matchAll(/(?<!function )\b(register\w+)\(/g)].map(([, n]) => n))
  );
  return files.flatMap((raw) => {
    // Some files of routes are never registered, so nobody serves what is in them.
    const own = [...raw.matchAll(/\bfunction (register\w+)/g)].map(([, name]) => name);
    if (own.length > 0 && !own.some((name) => called.has(name))) return [];
    const prefix = /const PREFIX = '([^']+)'/.exec(raw)?.[1] ?? '';
    return [...raw.replaceAll('${PREFIX}', prefix).matchAll(call)].map(([, method, path]) => ({
      method: method!.toUpperCase(),
      segments: segmentsOf(path!, /^:/),
    }));
  });
}

interface CoreCall {
  /** What made the call, and the arguments it had. */
  from: string;
  args: string;
  method: string;
  path: string;
}

/**
 * The route that answers a call, as "GET /path/*". A route parameter may only
 * take what came from the arguments: `POST /profiles/switch` is not served by
 * `/profiles/{id}`, although that route would answer it.
 */
function findRoute(routes: Route[], { method, path, args }: CoreCall): string | undefined {
  const segments = path.split('/').map(decodeURIComponent);
  const isGiven = (segment: string) =>
    args.includes(segment) || segment.toLowerCase().includes(MARK);
  const fits = (route: Route) =>
    route.segments.length === segments.length &&
    route.segments.every((name, i) => name === null || name === segments[i]);
  const literals = (route: Route) => route.segments.filter((name) => name !== null).length;
  const [best] = routes.filter(fits).sort((a, b) => literals(b) - literals(a));
  if (!best?.segments.every((name, i) => name !== null || isGiven(segments[i]!))) return;
  const template = best.segments.map((name) => name ?? '*').join('/');
  const served = routes.some(
    (route) =>
      route.method === method && route.segments.map((name) => name ?? '*').join('/') === template
  );
  return served ? `${method} ${template}` : undefined;
}

// ─── Calls ───────────────────────────────────────────────────────────────────

/** In every string that a call gets, and in every id that core answers with. */
const MARK = 'zz1';

type JsonSchema = Record<string, any>;

/** A value that fits the schema, with every property. */
function sample(schema: JsonSchema): unknown {
  if (schema.enum) return schema.enum[0];
  if ('const' in schema) return schema.const;
  const [variant] = schema.anyOf ?? schema.oneOf ?? [];
  if (variant) return sample(variant);
  switch (schema.type) {
    case 'object':
      return Object.fromEntries(
        Object.entries((schema.properties ?? {}) as Record<string, JsonSchema>).map(
          ([name, property]) => [name, sample(property)]
        )
      );
    case 'array':
      return [sample(schema.items ?? {})];
    case 'integer':
    case 'number':
      return Math.max(schema.minimum ?? 0, Math.min(schema.maximum ?? 7, 7));
    case 'boolean':
      return true;
    default:
      if (schema.format === 'date') return '2026-01-02';
      if (schema.format === 'date-time') return '2026-01-02T03:04:05Z';
      if (schema.format === 'uri') return `https://${MARK}.test/`;
      return MARK.padEnd(schema.minLength ?? 0, 'z');
  }
}

/** Every group on, but for those that act on this machine or on the network. */
function config(): McpServiceConfig {
  const groups = Object.keys(McpServiceConfigSchema.shape).filter((key) =>
    key.startsWith('expose')
  );
  return McpServiceConfigSchema.parse({
    ...Object.fromEntries(groups.map((key) => [key, true])),
    exposeFilesystem: false,
    exposeWeb: false,
    exposeBrowser: false,
    exposeSecurityTools: false,
    exposeNetworkTools: false,
    exposeDockerTools: false,
    allowedPaths: [],
    tokenSecret: MARK.padEnd(32, 'z'),
    coreUrl: 'http://core.test',
    autoRegister: true,
  });
}

/** What core answers here: enough for the calls that follow a first one. */
const ANSWER = {
  id: MARK,
  node: { id: MARK },
  server: { id: MARK },
  valid: true,
  permissions: ['*'],
  keys: [],
  secrets: {},
  // for the desktop and diagnostic tools
  allowDesktopControl: true,
  allowCamera: true,
  personality: { body: { capabilities: ['vision', 'limb_movement', 'diagnostics'] } },
};

const calls: CoreCall[] = [];
let home: string;

/** Run something, and note what it asks of core. */
async function record(
  from: string,
  args: unknown,
  run: () => Promise<unknown>,
  answer: unknown = ANSWER
): Promise<void> {
  const given = `${JSON.stringify(args)} ${MARK}`;
  vi.stubGlobal('fetch', async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(input);
    if (url.hostname !== 'core.test') return Response.json({});
    calls.push({ from, args: given, method: init.method ?? 'GET', path: url.pathname });
    return Response.json(answer);
  });
  // Not every answer here has the shape that the caller needs in the end.
  await run().catch(() => undefined);
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'mcp-contract-'));
  vi.stubEnv('HOME', home);
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const core = new CoreApiClient({ coreUrl: 'http://core.test', apiKey: 'key' });

  const { client } = await connect(async (server) => {
    await registerAllTools(server, core, config(), passThrough());
    registerAllResources(server, core);
    registerAllPrompts(server, core);
  });
  const { tools } = await client.listTools();
  for (const { name, inputSchema } of tools) {
    const all = sample(inputSchema) as Record<string, unknown>;
    const optional = Object.keys(all).filter((key) => !inputSchema.required?.includes(key));
    const without = (keys: string[]) =>
      Object.fromEntries(Object.entries(all).filter(([key]) => !keys.includes(key)));
    // Which call a tool makes can depend on an argument being there or not.
    for (const omitted of [[], optional, ...optional.map((key) => [key])]) {
      const args = without(omitted);
      await record(name, args, () => client.callTool({ name, arguments: args }));
    }
  }
  for (const { uri } of (await client.listResources()).resources) {
    await record(uri, {}, () => client.readResource({ uri }));
  }
  for (const { uriTemplate } of (await client.listResourceTemplates()).resourceTemplates) {
    const uri = uriTemplate.replace(/\{\w+\}/g, MARK);
    await record(uriTemplate, {}, () => client.readResource({ uri }));
  }
  for (const { name, arguments: parameters = [] } of (await client.listPrompts()).prompts) {
    const args = Object.fromEntries(parameters.map((parameter) => [parameter.name, MARK]));
    await record(name, args, () => client.getPrompt({ name, arguments: args }));
  }

  const page = { content: `https://${MARK}.test/` };
  await record('kb_add_document', page, () =>
    client.callTool({ name: 'kb_add_document', arguments: page })
  );

  // The web tools are off above. This one asks search servers through core, and
  // with a provider that has no key it asks nobody else.
  const web = await connect((server) => {
    registerWebTools(server, { ...config(), exposeWeb: true }, passThrough(), core);
  });
  const search = { query: MARK, providers: ['serpapi'] };
  await record('web_search_multi', search, () => web.call('web_search_multi', search), {
    servers: [{ id: 'exa', name: 'Exa', enabled: true }],
  });

  await record('secrets', {}, () => enrichConfigWithSecrets(config(), core));
  await record('audit logger', {}, () =>
    createAuditLogger(core).log({ event: 'e', level: 'info', message: 'm' })
  );
  await record('server', {}, async () => {
    const server = new McpServiceServer({ config: { ...config(), port: 0 }, coreClient: core });
    await server.start();
    await server.getApp().inject({ url: '/mcp/v1', headers: { authorization: 'Bearer token' } });
    await server.stop();
  });
}, 120_000);

afterAll(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

const describeCall = ({ from, method, path }: CoreCall) => `${from}: ${method} ${path}`;

describe('requests to core', () => {
  const rust = rustRoutes();
  const gateway = gatewayRoutes();

  it('knows the routes of both cores', () => {
    expect(rust.length).toBeGreaterThan(900);
    expect(gateway.length).toBeGreaterThan(900);
  });

  it('go to routes that a core serves', () => {
    const lost = calls.filter((call) => !findRoute(rust, call) && !findRoute(gateway, call));
    const described = lost.map((call) => describeCall(call).replaceAll(/zz\d+/g, '*'));
    expect([...new Set(described)].sort()).toEqual(NOBODY_SERVES);
  });

  it('need the TypeScript gateway only where this is listed', () => {
    const gatewayOnly = calls
      .filter((call) => !findRoute(rust, call))
      .map((call) => findRoute(gateway, call))
      .filter((route) => route !== undefined);
    expect([...new Set(gatewayOnly)].sort()).toEqual([...GATEWAY_ONLY].sort());
  });

  it('are all seen here', () => {
    const unseen: string[] = [];
    for (const file of globSync('**/!(*.test).ts', { cwd: SRC })) {
      if (OTHER_SERVICES.includes(file) || file.startsWith('test-support')) continue;
      const source = readFileSync(join(SRC, file), 'utf-8');
      for (const [, , literal] of source.matchAll(/(['"`])(\/api\/v1\/[^'"`\s]*)\1/g)) {
        if (literal === OWN_ROUTE) continue;
        const pattern = literal!
          .replace(/\?.*/, '')
          .split(/\$\{[^}]*\}/)
          .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
          .join('[^/]*');
        // A constant can hold the beginning of several paths.
        const seen = new RegExp(`^${pattern}(/|$)`);
        if (!calls.some(({ path }) => seen.test(path))) unseen.push(`${file}: ${literal}`);
      }
    }
    expect(unseen).toEqual([]);
  });

  it('would not go unnoticed if nobody served them', () => {
    const call = (method: string, path: string): CoreCall => ({
      from: '',
      args: MARK,
      method,
      path,
    });
    for (const [method, path] of [
      ['GET', '/api/v1/no/such/route'],
      ['PATCH', '/health'],
      // `/voice/profiles/{id}` would take this for a profile named "switch"
      ['GET', '/api/v1/voice/profiles/switch'],
    ] as const) {
      expect(findRoute(rust, call(method, path)), path).toBeUndefined();
      expect(findRoute(gateway, call(method, path)), path).toBeUndefined();
    }
    expect(findRoute(rust, call('GET', `/api/v1/voice/profiles/${MARK}`))).toBeDefined();
  });
});
