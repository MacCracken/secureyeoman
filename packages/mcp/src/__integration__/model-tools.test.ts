/**
 * What a model learns of the tools: from their registration here, through the
 * request with which this service announces itself to core and core's storage,
 * to the tools of a chat request.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  McpServiceConfigSchema,
  McpServerCreateSchema,
  type McpFeatures,
  type McpServerCreate,
  type Tool,
} from '@secureyeoman/shared';
import { selectMcpToolSchemas } from '../../../core/src/ai/chat-routes.js';
import { McpClientManager } from '../../../core/src/mcp/client.js';
import { McpStorage, type McpFeatureConfig } from '../../../core/src/mcp/storage.js';
import { loadConfig } from '../config/config.js';
import { AutoRegistration } from '../registration/auto-register.js';
import { connect, fakeCore, passThrough } from '../test-support/fake-core.js';
import { registerAllTools } from '../tools/index.js';
import { clearGlobalToolRegistry, globalToolRegistry } from '../tools/tool-utils.js';

/** The limit of both cores for a JSON body (bodyLimits.defaultBytes, DEFAULT_LIMIT). */
const CORE_BODY_LIMIT = 1_048_576;

/** Gemini answers 400 to a request with any other keyword in the parameters of a tool. */
const GEMINI_KEYWORDS = [
  'anyOf',
  'default',
  'description',
  'enum',
  'format',
  'items',
  'maxItems',
  'maxLength',
  'maximum',
  'minItems',
  'minLength',
  'minimum',
  'pattern',
  'properties',
  'required',
  'type',
];

type Schema = Record<string, any>;

/** A switch or a permission for every group there is. */
const allOn = new Proxy({}, { get: () => true });

let sent: Required<McpServerCreate>;
let bodySize: number;
/** What the MCP protocol answers to tools/list. */
let listed: Schema[];
let forModel: Tool[];

/** Core's storage, with an array in place of its table of tools. */
class RowStorage extends McpStorage {
  private rows: object[] = [];

  constructor(private readonly server: McpServerCreate) {
    super();
  }
  override async getServer(id: string) {
    return { ...this.server, id, createdAt: 0, updatedAt: 0 };
  }
  protected override async withTransaction<T>(run: (client: never) => Promise<T>): Promise<T> {
    const query = async (sql: string, [, name, description, schema]: string[]) => {
      if (sql.startsWith('DELETE')) this.rows = [];
      else this.rows.push({ name, description, input_schema: JSON.parse(schema!) });
    };
    return run({ query } as never);
  }
  protected override async queryMany<T>(): Promise<T[]> {
    return this.rows as T[];
  }
}

/** Core after a restart: it has the tools only from its storage. */
async function restartedCore(server: McpServerCreate): Promise<McpClientManager> {
  const storage = new RowStorage(server);
  const logger = { info: vi.fn(), debug: vi.fn() } as never;
  await new McpClientManager(storage, { logger }).registerTools('s1', server.name, server.tools!);
  const restarted = new McpClientManager(storage, { logger });
  await restarted.discoverTools('s1');
  return restarted;
}

beforeAll(async () => {
  vi.spyOn(console, 'error').mockReturnValue(undefined);
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const groups = Object.keys(McpServiceConfigSchema.shape).filter((key) =>
    key.startsWith('expose')
  );
  const config = McpServiceConfigSchema.parse({
    ...Object.fromEntries(groups.map((key) => [key, true])),
    allowedPaths: ['/nowhere'],
  });
  const core = fakeCore({ 'POST /api/v1/mcp/servers': { server: { id: 's1' } } });

  clearGlobalToolRegistry();
  const { client } = await connect((server) =>
    registerAllTools(server, core.client, config, passThrough())
  );
  ({ tools: listed } = await client.listTools());
  await new AutoRegistration(core.client, config).register();

  const { body } = core.requests.find(({ path }) => path === '/api/v1/mcp/servers')!;
  bodySize = Buffer.byteLength(JSON.stringify(body));
  sent = McpServerCreateSchema.parse(body) as Required<McpServerCreate>;

  const manager = await restartedCore(sent);
  ({ schemasToSend: forModel } = selectMcpToolSchemas(
    manager.getAllTools(),
    [],
    allOn as McpFeatureConfig,
    allOn as McpFeatures,
    'hello',
    []
  ));
}, 60_000);

afterAll(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the registration with core', () => {
  it('describes every tool as the MCP protocol does', () => {
    expect(sent.tools.length).toBeGreaterThan(500);
    expect(sent.tools).toEqual(
      listed.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))
    );
  });

  it('names only tools that core can call', () => {
    expect(sent.tools.filter(({ name }) => !globalToolRegistry.has(name))).toEqual([]);
  });

  it('leaves out a group that is switched off when core has no switch to filter it', async () => {
    const config = loadConfig({ MCP_EXPOSE_PDF: 'false', MCP_EXPOSE_CHARTING: 'false' });
    const { client } = await connect((server) =>
      registerAllTools(server, fakeCore().client, config, passThrough())
    );
    const { tools } = await client.listTools();
    const names = tools.map(({ name }) => name);
    expect(names).toContain('knowledge_search');
    expect(names.filter((name) => /^(pdf|chart|sra|dlp|tee|constitutional)_/.test(name))).toEqual(
      []
    );
  });

  it('fits the body limit of core with every group switched on', () => {
    expect(bodySize).toBeLessThan(CORE_BODY_LIMIT);
  });
});

describe('the tools for a model', () => {
  it('have the arguments of the registered ones', () => {
    const argumentsOf = (tools: Schema[], key: 'parameters' | 'inputSchema') =>
      Object.fromEntries(
        tools.map(({ name, [key]: schema }) => [
          name,
          { all: Object.keys(schema.properties), required: schema.required, type: schema.type },
        ])
      );
    expect(argumentsOf(forModel, 'parameters')).toEqual(argumentsOf(listed, 'inputSchema'));

    const search = forModel.find(({ name }) => name === 'knowledge_search')!;
    expect(search.parameters).toMatchObject({
      type: 'object',
      properties: { query: { type: 'string', description: 'Search query' } },
      required: ['query'],
    });
  });

  it('use only what every provider accepts', () => {
    const refused: string[] = [];
    const check = (schema: Schema, at: string) => {
      for (const [key, value] of Object.entries(schema)) {
        if (!GEMINI_KEYWORDS.includes(key)) refused.push(`${at}: ${key}`);
        if (key === 'format' && value !== 'date-time') refused.push(`${at}: format ${value}`);
        if (key === 'type' && typeof value !== 'string') refused.push(`${at}: types ${value}`);
        if (key === 'items' && Array.isArray(value)) refused.push(`${at}: tuple`);
      }
      if (!schema.type && !schema.anyOf) refused.push(`${at}: no type`);
      if (schema.type === 'array' && !schema.items) refused.push(`${at}: no items`);
      if (schema.enum && schema.type !== 'string') refused.push(`${at}: enum of ${schema.type}`);
      if (schema.enum?.some((entry: unknown) => typeof entry !== 'string')) {
        refused.push(`${at}: enum ${schema.enum}`);
      }
      for (const [name, property] of Object.entries(schema.properties ?? {})) {
        check(property as Schema, `${at}.${name}`);
      }
      if (schema.items) check(schema.items, `${at}[]`);
      for (const variant of schema.anyOf ?? []) check(variant, `${at}|`);
    };
    for (const { name, parameters } of forModel) check(parameters as Schema, name);
    expect(refused).toEqual([]);
  });

  it('have names and descriptions of a length that every provider accepts', () => {
    for (const { name, description } of forModel) {
      expect(name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
      expect(description!.length, name).toBeLessThanOrEqual(200);
    }
  });
});
