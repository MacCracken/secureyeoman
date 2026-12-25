/**
 * Tools in the chat, from the route to the wire: a real AIClient and its providers against
 * a local server that stands in for OpenAI, Anthropic and Google.
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import Fastify from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ModelConfigSchema,
  type AIRequest,
  type McpToolDef,
  type ModelConfig,
  type Tool,
} from '@secureyeoman/shared';
import type { SecureYeoman } from '../secureyeoman.js';
import { getCreationTools } from '../soul/creation-tools.js';
import { AIClient } from './client.js';
import { registerChatRoutes } from './chat-routes.js';

const { info } = vi.hoisted(() => ({ info: vi.fn() }));
vi.mock('../logging/logger.js', () => {
  const logger = { info, warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn() };
  return { getLogger: () => ({ ...logger, child: () => logger }) };
});

let server: Server;
let base: string;
let sent: any[];
/** What the model does in each round: text, or calls of tools, the first with text before it. */
let rounds: (string | { name: string; args: object; json?: string; text?: string }[])[];
/** The models whose provider is out of order. */
let down: string[];

const frames = (...events: object[]) =>
  events.map((e) => `data: ${JSON.stringify(e)}\r\n\r\n`).join('');

/** One round in the words of the API that was asked, streamed or not. */
function speak(url: string, streamed: boolean, round: (typeof rounds)[number]): string {
  const text = typeof round === 'string' ? round : (round[0]?.text ?? '');
  const calls = typeof round === 'string' ? [] : round;
  const id = (i: number) => `call_${sent.length}_${i}`;

  if (url.includes('GenerateContent') || url.includes('generateContent')) {
    const answer = {
      candidates: [
        {
          content: {
            role: 'model',
            parts: calls.length
              ? calls.map(({ name, args }, i) => ({
                  functionCall: { name, args },
                  ...(i === 0 ? { thoughtSignature: `sig-${sent.length}` } : {}),
                }))
              : [{ text }],
          },
          finishReason: 'STOP',
        },
      ],
      usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 3, totalTokenCount: 10 },
    };
    return streamed ? frames(answer) : JSON.stringify(answer);
  }

  if (url.includes('/messages')) {
    const content = calls.length
      ? calls.map(({ name, args }, i) => ({ type: 'tool_use', id: id(i), name, input: args }))
      : [{ type: 'text', text }];
    const message = {
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      model: 'm',
      content,
      stop_reason: calls.length ? 'tool_use' : 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 7, output_tokens: 3 },
    };
    if (!streamed) return JSON.stringify(message);
    const events: ({ type: string } & Record<string, unknown>)[] = [
      { type: 'message_start', message: { ...message, content: [], stop_reason: null } },
      ...content.flatMap((block, index) => [
        {
          type: 'content_block_start',
          index,
          content_block: 'input' in block ? { ...block, input: {} } : { type: 'text', text: '' },
        },
        {
          type: 'content_block_delta',
          index,
          delta:
            'input' in block
              ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) }
              : { type: 'text_delta', text },
        },
        { type: 'content_block_stop', index },
      ]),
      {
        type: 'message_delta',
        delta: { stop_reason: message.stop_reason },
        usage: { output_tokens: 3 },
      },
      { type: 'message_stop' },
    ];
    return events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
  }

  if (url.endsWith('/responses')) {
    const output = [
      { type: 'reasoning', id: `rs_${sent.length}`, summary: [], encrypted_content: 'secret' },
      ...(text
        ? [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }]
        : []),
      ...calls.map(({ name, args }, i) => ({
        type: 'function_call',
        id: `fc_${i}`,
        call_id: id(i),
        name,
        arguments: JSON.stringify(args),
      })),
    ];
    return frames(
      ...(text ? [{ type: 'response.output_text.delta', delta: text }] : []),
      ...output.map((item) => ({ type: 'response.output_item.added', item })),
      {
        type: 'response.completed',
        response: { output, usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10 } },
      }
    );
  }

  const finish_reason = calls.length ? 'tool_calls' : 'stop';
  const usage = { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 };
  const tool_calls = calls.map(({ name, args, json }, index) => ({
    index,
    id: id(index),
    type: 'function',
    function: { name, arguments: json ?? JSON.stringify(args) },
  }));
  if (!streamed) {
    return JSON.stringify({
      id: 'c1',
      choices: [
        {
          index: 0,
          finish_reason,
          message: { role: 'assistant', content: text, ...(calls.length ? { tool_calls } : {}) },
        },
      ],
      usage,
    });
  }
  return (
    frames(
      ...(text ? [{ choices: [{ index: 0, delta: { content: text }, finish_reason: null }] }] : []),
      ...tool_calls.map((call) => ({
        choices: [{ index: 0, delta: { tool_calls: [call] }, finish_reason: null }],
      })),
      { choices: [{ index: 0, delta: {}, finish_reason }] },
      { choices: [], usage }
    ) + 'data: [DONE]\n\n'
  );
}

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (d: Buffer) => (body += d.toString()));
    req.on('end', () => {
      const request = JSON.parse(body);
      if (down.includes(request.model)) {
        res.writeHead(503).end('{}');
        return;
      }
      if (request.model?.startsWith('gpt-6') && request.tools && !req.url?.endsWith('/responses')) {
        const message = 'Function tools are not supported in /v1/chat/completions';
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message } }));
        return;
      }
      sent.push(request);
      const streamed = request.stream === true || !!req.url?.includes('streamGenerateContent');
      res.writeHead(200, {
        'content-type': streamed ? 'text/event-stream' : 'application/json',
      });
      res.end(speak(req.url ?? '', streamed, rounds.shift() ?? 'Done'));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise((resolve) => server.close(resolve)));

beforeEach(() => {
  sent = [];
  rounds = [];
  down = [];
  info.mockClear();
  for (const key of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GOOGLE_API_KEY']) {
    vi.stubEnv(key, 'test-key');
  }
  vi.stubEnv('ANTHROPIC_BASE_URL', base);
  const realFetch = globalThis.fetch;
  vi.stubGlobal('fetch', (url: URL | string, init: RequestInit) =>
    realFetch(
      typeof url === 'string' || url instanceof URL
        ? String(url).replace('https://generativelanguage.googleapis.com', base)
        : url,
      init
    )
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const tool = (name: string, serverName = 'YEOMAN MCP'): McpToolDef => ({
  name,
  description: name,
  serverName,
  serverId: `id of ${serverName}`,
  inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
});
const numbered = (prefix: string, count: number, serverName?: string) =>
  Array.from({ length: count }, (_, i) => tool(`${prefix}_${i}`, serverName));

const MODELS: Record<'openai' | 'gpt6' | 'anthropic' | 'gemini', Partial<ModelConfig>> = {
  openai: { provider: 'openai', model: 'gpt-4o', apiKeyEnv: 'OPENAI_API_KEY' },
  gpt6: { provider: 'openai', model: 'gpt-6.1-sol', apiKeyEnv: 'OPENAI_API_KEY' },
  anthropic: {
    provider: 'anthropic',
    model: 'claude-opus-5-6',
    apiKeyEnv: 'ANTHROPIC_API_KEY',
  },
  gemini: { provider: 'gemini', model: 'gemini-3-flash', apiKeyEnv: 'GOOGLE_API_KEY' },
};

interface Setup {
  mcpTools?: McpToolDef[];
  ownTools?: Tool[];
  /** The switches of the MCP settings. */
  operator?: Record<string, unknown>;
  personality?: Record<string, boolean>;
  selectedServers?: string[];
  callTool?: (serverId: string, name: string, args: unknown) => Promise<unknown>;
  provider?: keyof typeof MODELS;
  modelFallbacks?: { provider: string; model: string }[];
  message?: string;
  managers?: Record<string, unknown>;
  enableCitations?: boolean;
  policy?: Record<string, boolean>;
  /** More of the body of the personality. */
  body?: Record<string, unknown>;
}

const callTool = vi.fn();

async function chat(
  url: string,
  setup: Setup
): Promise<{ content: string; events: any[]; answer: any }> {
  callTool.mockReset();
  callTool.mockImplementation(setup.callTool ?? (async () => ({ content: [] })));
  const client = new AIClient({
    model: ModelConfigSchema.parse({ ...MODELS[setup.provider ?? 'openai'], baseUrl: base }),
    retryConfig: { maxRetries: 0 },
  });
  const nothing = () => null;
  const personality = {
    id: 'p1',
    name: 'FRIDAY',
    modelFallbacks: setup.modelFallbacks ?? [],
    body: {
      enabled: true,
      selectedServers: setup.selectedServers ?? [],
      mcpFeatures: setup.personality ?? {},
      enableCitations: setup.enableCitations,
      ...setup.body,
    },
  };
  const secureYeoman = {
    getAIClient: () => client,
    getSoulManager: () => ({
      composeSoulPrompt: async () => 'You are FRIDAY.',
      getActiveTools: async () => setup.ownTools ?? [],
      getPersonality: async () => personality,
      getActivePersonality: async () => personality,
      processSentimentFeedback: async () => undefined,
    }),
    getBrainManager: () => {
      throw new Error('no brain');
    },
    getConfig: () => ({
      security: {
        promptGuard: { mode: 'disabled' },
        responseGuard: { mode: 'disabled' },
        llmJudge: { enabled: false, triggers: { automationLevels: [] } },
        contentGuardrails: { enabled: false, blockList: [], blockedTopics: [] },
        abuseDetection: { enabled: false },
        inputValidation: {},
        allowNetBoxWrite: false,
        ...setup.policy,
      },
    }),
    getValidator: () => ({ validate: () => ({ blocked: false }) }),
    getAuditChain: () => ({ record: async () => undefined }),
    getRateLimiter: () => ({ check: () => ({ allowed: true }), addRule: () => undefined }),
    getMcpClientManager: () => ({ getAllTools: () => setup.mcpTools ?? [], callTool }),
    getMcpStorage: () => ({ getConfig: async () => setup.operator ?? {} }),
    getUsageAnomalyDetector: nothing,
    getAbTestManager: nothing,
    getCostBudgetChecker: nothing,
    getConversationStorage: nothing,
    ...setup.managers,
  } as unknown as SecureYeoman;

  const app = Fastify();
  registerChatRoutes(app, { secureYeoman });
  const res = await app.inject({
    method: 'POST',
    url,
    payload: { message: setup.message ?? 'Hello' },
  });
  await app.close();
  expect(res.statusCode).toBe(200);
  if (!url.endsWith('/stream')) {
    return { content: res.json().content, events: [], answer: res.json() };
  }
  const events = res.body
    .split('\n\n')
    .filter((frame) => frame.startsWith('data: '))
    .map((frame) => JSON.parse(frame.slice(6)));
  const answer = events.find((e) => e.type === 'done');
  return { content: answer?.content, events, answer };
}

/** The names a request offers, whatever the API calls the list. */
const offered = (request: any): string[] =>
  (request.tools?.[0]?.functionDeclarations ?? request.tools ?? []).map(
    (t: any) => t.function?.name ?? t.name
  );

describe.each(['/api/v1/chat', '/api/v1/chat/stream'])('POST %s', (url) => {
  it('reports each tool call to the event subscriptions, by name only', async () => {
    const publish = vi.fn();
    rounds = [
      [
        { name: 'find_file', args: { path: '/private/a' } },
        { name: 'read_file', args: { path: '/private/a' } },
        { name: 'delete_workflow', args: { id: 'w1' } },
      ],
      'Done',
    ];
    await chat(url, {
      mcpTools: [tool('find_file'), tool('read_file')],
      ownTools: getCreationTools({ workflows: true } as never, true),
      callTool: async (_server, name) => {
        if (name === 'read_file') throw new Error('No such file');
        return { content: [{ type: 'text', text: 'private text' }] };
      },
      policy: { allowWorkflows: true },
      managers: {
        getEventDispatcher: () => ({ publish }),
        getWorkflowManager: () => ({
          getDefinition: async () => null,
          deleteDefinition: async () => true,
        }),
      },
    });
    expect(publish.mock.calls.map(([type, { toolName }]) => [type, toolName])).toEqual([
      ['tool.called', 'find_file'],
      ['tool.completed', 'find_file'],
      ['tool.called', 'read_file'],
      ['tool.failed', 'read_file'],
      ['tool.called', 'delete_workflow'],
      ['tool.completed', 'delete_workflow'],
    ]);
    const [[, called], [, completed]] = publish.mock.calls;
    expect(completed).toMatchObject({ callId: called.callId, personalityId: 'p1' });
    expect(JSON.stringify(publish.mock.calls)).not.toContain('private');
  });

  describe('with more tools than the provider takes', () => {
    const mcpTools = [...numbered('knowledge', 130), tool('diagnose_wifi'), tool('task_create')];

    it('offers OpenAI no more than 128, and logs how many are left out', async () => {
      await chat(url, { mcpTools });
      expect(sent[0].tools).toHaveLength(128);
      expect(info).toHaveBeenCalledWith(
        expect.objectContaining({ limit: 128, leftOut: 4 }),
        expect.stringContaining('4 tools')
      );
    });

    it('keeps the tool that the user names, and the one the message is about', async () => {
      await chat(url, { mcpTools, message: 'Use diagnose_wifi, then make a task' });
      expect(offered(sent[0])).toEqual(expect.arrayContaining(['diagnose_wifi', 'task_create']));
    });

    it('offers the same tools for the same message', async () => {
      await chat(url, { mcpTools, message: 'Diagnose my network' });
      await chat(url, { mcpTools, message: 'Diagnose my network' });
      expect(offered(sent[0])).toEqual(offered(sent[1]));
    });

    it('offers all of them to Anthropic, which has no such limit', async () => {
      await chat(url, { mcpTools, provider: 'anthropic' });
      expect(offered(sent[0])).toHaveLength(132);
      expect(info).not.toHaveBeenCalled();
    });

    it('goes by the lowest limit among the models that may answer', async () => {
      await chat(url, {
        mcpTools,
        provider: 'anthropic',
        modelFallbacks: [{ provider: 'openai', model: 'gpt-4o' }],
      });
      expect(offered(sent[0])).toHaveLength(128);
    });
  });

  it('offers and runs a tool only when the operator and the personality have it on', async () => {
    const setup = {
      mcpTools: [tool('docker_exec')],
      message: 'docker_exec please',
      operator: { exposeDockerTools: true },
    };
    rounds = [[{ name: 'docker_exec', args: {} }], 'Sorry'];
    await chat(url, setup);
    expect(offered(sent[0])).toEqual([]);
    expect(callTool).not.toHaveBeenCalled();
    expect(sent[1].messages.at(-1).content).toContain('not enabled for this personality');

    sent = [];
    rounds = [[{ name: 'docker_exec', args: {} }], 'Done'];
    await chat(url, { ...setup, personality: { exposeDocker: true } });
    expect(offered(sent[0])).toEqual(['docker_exec']);
    expect(callTool).toHaveBeenCalledOnce();
  });

  it('does not offer NetBox while the security policy forbids it', async () => {
    await chat(url, {
      mcpTools: [tool('netbox_devices')],
      message: 'Look into netbox_devices',
      operator: { exposeNetworkTools: true },
      personality: { exposeNetBox: true },
    });
    expect(offered(sent[0])).toEqual([]);
  });

  it('offers the tools of a server that the personality has selected by its id', async () => {
    await chat(url, { mcpTools: [tool('look_up', 'wiki')], selectedServers: ['id of wiki'] });
    expect(offered(sent[0])).toEqual(['look_up']);
  });

  it('offers and runs a creation tool only when the security policy allows it as well', async () => {
    const executeSwarm = vi.fn().mockResolvedValue({ id: 's1', status: 'completed' });
    const listTemplates = async () => ({ templates: [{ id: 't1', name: 'recon' }], total: 1 });
    const setup = {
      ownTools: getCreationTools({ subAgents: true, allowSwarms: true }, true),
      managers: {
        getTaskStorage: () => null,
        getApprovalManager: () => null,
        getSwarmManager: () => ({ executeSwarm, listTemplates }),
      },
    };
    const swarm = [{ name: 'create_swarm', args: { template: 'recon', task: 'scan' } }];
    rounds = [swarm, 'Sorry'];
    await chat(url, { ...setup, policy: { allowSubAgents: true } });
    expect(offered(sent[0])).toContain('delegate_task');
    expect(offered(sent[0])).not.toContain('create_swarm');
    expect(executeSwarm).not.toHaveBeenCalled();

    sent = [];
    rounds = [swarm, 'Done'];
    await chat(url, { ...setup, policy: { allowSubAgents: true, allowSwarms: true } });
    expect(offered(sent[0])).toContain('create_swarm');
    expect(executeSwarm).toHaveBeenCalledOnce();
  });

  it('gives a creation tool that the personality does not have no chance to run', async () => {
    const createSkill = vi.fn();
    rounds = [[{ name: 'create_skill', args: { name: 'x' } }], 'Sorry'];
    await chat(url, { managers: { getTaskStorage: () => null, createSkill } });
    expect(sent[1].messages.at(-1).content).toContain('not enabled for this personality');
  });

  it('runs no dynamic tool for a personality without a body', async () => {
    const execute = vi.fn().mockResolvedValue({ output: 'ran', isError: false });
    const setup = {
      managers: { getDynamicToolManager: () => ({ has: () => true, execute }) },
    };
    rounds = [[{ name: 'made_up', args: {} }], 'Sorry'];
    await chat(url, { ...setup, body: { enabled: false } });
    expect(execute).not.toHaveBeenCalled();
    expect(sent[1].messages.at(-1).content).toContain('not enabled for this personality');

    // With one, a tool that was registered a moment ago is not in the request, but may run
    rounds = [[{ name: 'made_up', args: {} }], 'Done'];
    await chat(url, setup);
    expect(execute).toHaveBeenCalledOnce();
  });

  it.each([
    ['nothing', undefined, 'null'],
    ['what JSON cannot hold', { n: 1n }, 'cannot be shown'],
  ])('goes on after a dynamic tool that returns %s', async (_what, output, told) => {
    rounds = [[{ name: 'made_up', args: {} }], 'Done'];
    const execute = async () => ({ output, isError: false });
    const { content } = await chat(url, {
      managers: { getDynamicToolManager: () => ({ has: () => true, execute }) },
    });
    expect(sent[1].messages.at(-1).content).toContain(told);
    expect(content).toBe('Done');
  });

  it('calls the MCP tool that a skill brings, if the personality may use it', async () => {
    const setup = {
      ownTools: [{ name: 'fs_read', parameters: { type: 'object' as const, properties: {} } }],
      mcpTools: [tool('fs_read')],
      operator: { exposeFilesystem: true },
      message: 'fs_read please',
    };
    rounds = [[{ name: 'fs_read', args: {} }], 'Done'];
    await chat(url, { ...setup, personality: { exposeFilesystem: true } });
    expect(offered(sent[0])).toEqual(['fs_read']);
    expect(callTool).toHaveBeenCalledOnce();

    sent = [];
    await chat(url, setup);
    expect(offered(sent[0])).toEqual([]);
  });

  it('runs no tool with arguments that are not JSON, and tells the model', async () => {
    rounds = [[{ name: 'read_file', args: {}, json: '{"path": "/a' }], 'Done'];
    await chat(url, { mcpTools: [tool('read_file')] });
    expect(callTool).not.toHaveBeenCalled();
    expect(sent[1].messages.at(-1).content).toContain('not a valid JSON object');
  });

  it('runs no MCP tool while the emergency stop of the personality is on', async () => {
    rounds = [[{ name: 'read_file', args: {} }], 'Sorry'];
    await chat(url, {
      mcpTools: [tool('read_file')],
      body: { resourcePolicy: { emergencyStop: true } },
    });
    expect(callTool).not.toHaveBeenCalled();
    expect(sent[1].messages.at(-1).content).toContain('Emergency stop is active');
  });

  it('gives OpenAI its reasoning back with the results', async () => {
    rounds = [[{ name: 'read_file', args: { path: '/a' }, text: 'Let me look.' }], 'Done'];
    await chat(url, { provider: 'gpt6', mcpTools: [tool('read_file')] });
    expect(sent[0]).toMatchObject({ store: false, tools: [{ name: 'read_file', strict: false }] });
    expect(sent[1].input.slice(-4)).toMatchObject([
      { type: 'reasoning', encrypted_content: 'secret' },
      { type: 'message', content: [{ text: 'Let me look.' }] },
      { type: 'function_call', call_id: 'call_1_0', arguments: '{"path":"/a"}' },
      { type: 'function_call_output', call_id: 'call_1_0' },
    ]);
  });

  it('gives Gemini its signature back when it is the fallback of the personality', async () => {
    down = ['gpt-4o'];
    rounds = [[{ name: 'read_file', args: {} }], 'Done'];
    await chat(url, {
      mcpTools: [tool('read_file')],
      modelFallbacks: [{ provider: 'gemini', model: 'gemini-3-flash' }],
    });
    expect(sent[1].contents.at(-2).parts[0].thoughtSignature).toBe('sig-1');
  });

  describe.each(['openai', 'gpt6', 'anthropic', 'gemini'] as const)('with %s', (provider) => {
    /** The results that the last request gives back, in order. */
    const results = (request: any): { name?: string; content: string; failed?: boolean }[] =>
      provider === 'openai'
        ? request.messages
            .filter((m: any) => m.role === 'tool')
            .map((m: any) => ({ id: m.tool_call_id, content: m.content }))
        : provider === 'gpt6'
          ? request.input
              .filter((i: any) => i.type === 'function_call_output')
              .map((i: any) => ({ id: i.call_id, content: i.output }))
          : provider === 'anthropic'
            ? request.messages
                .at(-1)
                .content.map((b: any) => ({ id: b.tool_use_id, content: b.content }))
            : request.contents.at(-1).parts.map(({ functionResponse: { response } }: any) => ({
                content: response.output ?? response.error,
              }));
    const text = (value: string, isError = false) => ({
      content: [{ type: 'text', text: value }],
      isError,
    });

    it('runs calls made at once with their arguments, and answers each', async () => {
      rounds = [
        [
          { name: 'read_file', args: { path: '/a' } },
          { name: 'read_file', args: { path: '/b' } },
        ],
        'Both read',
      ];
      const { content } = await chat(url, {
        provider,
        mcpTools: [tool('read_file')],
        callTool: async (_server, _name, args) => text(`text of ${(args as any).path}`),
      });
      expect(callTool.mock.calls.map(([, , args]) => args)).toEqual([
        { path: '/a' },
        { path: '/b' },
      ]);
      expect(results(sent[1]).map((r) => r.content)).toEqual(['text of /a', 'text of /b']);
      expect(content).toBe('Both read');
    });

    it('tells the model that a tool failed, and goes on', async () => {
      rounds = [[{ name: 'read_file', args: {} }], [{ name: 'read_file', args: {} }], 'No luck'];
      const { content, events } = await chat(url, {
        provider,
        mcpTools: [tool('read_file')],
        callTool: async () => {
          if (callTool.mock.calls.length > 1) throw new Error('server is gone');
          return text('no such file', true);
        },
      });
      expect(content).toBe('No luck');
      expect(results(sent[1]).at(-1)!.content).toBe('no such file');
      expect(results(sent[2]).at(-1)!.content).toContain('server is gone');
      if (provider === 'anthropic') {
        expect(sent[1].messages.at(-1).content[0].is_error).toBe(true);
      }
      if (provider === 'gemini') {
        expect(sent[1].contents.at(-1).parts[0].functionResponse.response).toHaveProperty('error');
        expect(sent[1].contents.at(-2).parts[0].thoughtSignature).toBe('sig-1');
      }
      if (url.endsWith('/stream')) {
        expect(
          events.filter((e) => e.type === 'mcp_tool_result').map(({ success }) => success)
        ).toEqual([false, false]);
      }
    });

    it('cuts a very long result, and says so', async () => {
      rounds = [[{ name: 'read_file', args: {} }], 'Done'];
      await chat(url, {
        provider,
        mcpTools: [tool('read_file')],
        // The cut falls into the middle of an emoji, half of which is no valid text
        callTool: async () => text(`${'x'.repeat(15_999)}\u{1F600}${'y'.repeat(500_000)}`),
      });
      const [result] = results(sent[1]);
      expect(result!.content.length).toBeLessThan(16_100);
      expect(result!.content).toMatch(/x\n…\[truncated/);
    });

    it('cuts a very long failure as well', async () => {
      rounds = [[{ name: 'read_file', args: {} }], 'Done'];
      await chat(url, {
        provider,
        mcpTools: [tool('read_file')],
        callTool: async () => {
          throw new Error(`MCP tool call failed (502): ${'<p>'.repeat(100_000)}`);
        },
      });
      const [result] = results(sent[1]);
      expect(result!.content.length).toBeLessThan(16_200);
      expect(result!.content).toContain('failed (502)');
    });
  });

  it('lists what a web search found as sources of the answer', async () => {
    rounds = [[{ name: 'web_search', args: { query: 'cats' } }], 'Cats purr [1]'];
    const { answer } = await chat(url, {
      enableCitations: true,
      mcpTools: [tool('web_search')],
      message: 'Search the web for cats',
      operator: { exposeWeb: true, exposeWebSearch: true },
      personality: { exposeWeb: true, exposeWebSearch: true },
      callTool: async () => ({
        content: [
          {
            type: 'text',
            text: '## Search: "cats"\n\n1. **All about cats**\n   https://cats.example/\n   They purr.',
          },
        ],
      }),
    });
    expect(JSON.stringify(answer)).toContain('https://cats.example/');
  });

  it('goes on with the fallback model of the personality', async () => {
    down = ['gpt-4o'];
    const { content } = await chat(url, {
      modelFallbacks: [{ provider: 'anthropic', model: 'claude-opus-5-6' }],
    });
    expect(content).toBe('Done');
    expect(sent[0].model).toBe('claude-opus-5-6');
  });

  it('stops after twenty rounds of tools with a word about it', async () => {
    rounds = Array.from({ length: 30 }, () => [{ name: 'read_file', args: {} }]);
    const { content } = await chat(url, { mcpTools: [tool('read_file')] });
    expect(sent).toHaveLength(21);
    expect(content).toContain('20 rounds');
  });

  it('says that it stopped also when there is some text already', async () => {
    rounds = Array.from({ length: 30 }, () => [{ name: 'read_file', args: {}, text: 'Next.' }]);
    const { content, events } = await chat(url, { mcpTools: [tool('read_file')] });
    expect(content).toMatch(/Next\.\n\nI stopped after 20 rounds/);
    if (url.endsWith('/stream')) {
      expect(events.filter((e) => e.type === 'content_delta').at(-1).content).toContain('stopped');
    }
  });

  it('keeps to the hard boundaries of the active intent', async () => {
    rounds = [[{ name: 'read_file', args: {} }], 'Sorry'];
    await chat(url, {
      mcpTools: [tool('read_file')],
      managers: {
        getIntentManager: () => ({
          getActiveIntent: () => null,
          checkHardBoundaries: async () => ({ allowed: false, violated: { rule: 'no files' } }),
          checkPolicies: async () => ({ action: 'allow' }),
          getPermittedMcpTools: () => null,
        }),
      },
    });
    expect(callTool).not.toHaveBeenCalled();
    expect(sent[1].messages.at(-1).content).toContain('Hard boundary violated: no files');
  });

  it('does not offer two tools of one name, which providers refuse', async () => {
    const own: Tool = { name: 'look_up', parameters: { type: 'object', properties: {} } };
    await chat(url, {
      ownTools: [own, { ...own }],
      mcpTools: [tool('look_up'), tool('find.all', 'a'), tool('find_all', 'b')],
      selectedServers: ['a', 'b'],
    });
    expect(offered(sent[0])).toEqual(['look_up', 'find_all']);
  });
});

describe('AIClient', () => {
  it('cuts the tools of a caller that did not choose any to the limit', async () => {
    const client = new AIClient({
      model: ModelConfigSchema.parse({ ...MODELS.openai, baseUrl: base }),
      retryConfig: { maxRetries: 0 },
    });
    const request: AIRequest = {
      messages: [{ role: 'user', content: 'Hi' }],
      tools: numbered('t', 140).map(({ name }) => ({
        name,
        parameters: { type: 'object', properties: {} },
      })),
      stream: false,
    };
    await client.chat(request);
    for await (const _ of client.chatStream(request)) {
      /* consume */
    }
    expect(sent.map((r) => r.tools.length)).toEqual([128, 128]);
  });
});
