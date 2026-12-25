import type { AddressInfo } from 'node:net';
import Fastify, { type FastifyInstance } from 'fastify';
import { SignJWT } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ACTING_PERSONALITY_HEADER, type McpToolDef } from '@secureyeoman/shared';
import { runMcpTool } from '../ai/chat-tools.js';
import { actingPersonality } from '../ai/mcp-tool-selection.js';
import { createNoopLogger } from '../logging/logger.js';
import { WorkflowManager } from '../workflow/workflow-manager.js';
import { registerWorkflowRoutes } from '../workflow/workflow-routes.js';
import { createActingPersonalityHook, signActingPersonality } from './acting-personality.js';
import { McpClientManager } from './client.js';
import { LOCAL_MCP_NAME } from './tool-switches.js';

const SECRET = 'a-token-secret-for-this-test-only';
const body = { enabled: true, selectedServers: ['s1'], mcpFeatures: { exposeGit: true } };
const tool = { name: 'workflow_run', serverId: 'yeoman' } as McpToolDef;

/** Core and its MCP service, both over HTTP: a personality runs `workflow_run`. */
describe('a workflow that a personality runs through the MCP service', () => {
  let core: FastifyInstance;
  let service: FastifyInstance;
  let mcpClient: McpClientManager;
  /** What the agents of each run are held by. */
  let ranFor: unknown[];
  let personalities: Record<string, unknown>;

  const listen = async (app: FastifyInstance) => {
    await app.listen({ host: '127.0.0.1', port: 0 });
    return `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  };
  const startWorkflow = (headers: Record<string, string> = {}) =>
    core.inject({
      method: 'POST',
      url: '/api/v1/workflows/w1/run',
      headers,
      payload: { input: { x: 1 }, triggeredBy: 'mcp' },
    });

  beforeEach(async () => {
    ranFor = [];
    personalities = { p1: { id: 'p1', body } };

    const definition = { id: 'w1', name: 'w', isEnabled: true };
    const workflowManager = new WorkflowManager({
      storage: {
        getDefinition: async () => definition,
        createRun: async () => ({ id: 'r1' }),
      } as never,
      logger: createNoopLogger(),
    });
    vi.spyOn((workflowManager as any).engine, 'execute').mockImplementation(async () => {
      ranFor.push(actingPersonality.getStore());
    });
    core = Fastify();
    core.addHook(
      'preHandler',
      createActingPersonalityHook({
        getMcpClientManager: () => mcpClient,
        getSoulManager: () => ({
          getPersonality: async (id: string) => {
            if (id === 'db-is-down') throw new Error('connection terminated');
            return personalities[id] ?? null;
          },
        }),
      } as never)
    );
    registerWorkflowRoutes(core, { workflowManager });
    const coreUrl = await listen(core);

    // As packages/mcp: its own key, and the header as it came
    service = Fastify();
    service.post('/api/v1/internal/tool-call', async (request) => {
      const acting = request.headers[ACTING_PERSONALITY_HEADER];
      const res = await fetch(`${coreUrl}/api/v1/workflows/w1/run`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(acting && { [ACTING_PERSONALITY_HEADER]: String(acting) }),
        },
        body: JSON.stringify((request.body as any).arguments),
      });
      return { content: [{ type: 'text', text: String(res.status) }] };
    });
    const server = {
      id: 'yeoman',
      name: LOCAL_MCP_NAME,
      enabled: true,
      url: await listen(service),
    };
    mcpClient = new McpClientManager(
      { getServer: async () => server, getConfig: async () => ({}) } as never,
      { logger: createNoopLogger(), tokenSecret: SECRET }
    );
  });

  afterEach(async () => {
    await Promise.all([core.close(), service.close()]);
  });

  it('has the tools of that personality, whatever the model says', async () => {
    const args = { personalityId: 'p2', [ACTING_PERSONALITY_HEADER]: 'p2' };
    expect(await runMcpTool(mcpClient, tool, args, 'p1')).toMatchObject({ content: '202' });
    await vi.waitFor(() => {
      expect(ranFor).toEqual([
        { id: 'p1', selectedServers: ['s1'], mcpFeatures: { exposeGit: true } },
      ]);
    });
  });

  it('has them also when an agent of the personality runs it', async () => {
    const agent = () => runMcpTool(mcpClient, tool, {});
    await actingPersonality.run({ id: 'p1', selectedServers: [], mcpFeatures: {} }, agent);
    await vi.waitFor(() => {
      expect(ranFor).toMatchObject([{ id: 'p1', mcpFeatures: { exposeGit: true } }]);
    });
  });

  it('has no tools when the personality is gone', async () => {
    personalities = {};
    await runMcpTool(mcpClient, tool, {}, 'p1');
    await vi.waitFor(() => {
      expect(ranFor).toEqual([{ id: 'p1', selectedServers: [], mcpFeatures: {} }]);
    });
  });

  it('does not run while the personality cannot be read', async () => {
    const token = await signActingPersonality(SECRET, 'db-is-down');
    const res = await startWorkflow({ [ACTING_PERSONALITY_HEADER]: token });
    expect(res.statusCode).toBe(500); // The header is right, so it is no 403
    expect(ranFor).toEqual([]);
  });

  it('is held by the operator’s switches alone when the operator runs it', async () => {
    expect((await startWorkflow()).statusCode).toBe(202);
    await vi.waitFor(() => {
      expect(ranFor).toEqual([undefined]);
    });
  });

  it('does not run for a personality that core did not name', async () => {
    const own = await signActingPersonality(SECRET, 'p1');
    const [head, , signature] = own.split('.');
    const claims = Buffer.from(JSON.stringify({ type: 'acting_personality', sub: 'p2' }));
    const access = await new SignJWT({ type: 'access', sub: 'p1' })
      .setProtectedHeader({ alg: 'HS256' })
      .sign(new TextEncoder().encode(SECRET));
    for (const forged of [
      'p1',
      '',
      `${head}.${claims.toString('base64url')}.${signature}`,
      await signActingPersonality('another secret', 'p1'),
      access,
    ]) {
      const res = await startWorkflow({ [ACTING_PERSONALITY_HEADER]: forged });
      expect(res.statusCode).toBe(403);
    }
    expect((await startWorkflow({ [ACTING_PERSONALITY_HEADER]: own })).statusCode).toBe(202);
    await vi.waitFor(() => {
      expect(ranFor).toMatchObject([{ id: 'p1' }]);
    });
  });
});
