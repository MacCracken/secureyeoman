/**
 * Network tools against fake devices behind the ssh2 client: which hosts are
 * contacted, which commands reach them, and what is said about failures.
 */

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import type { McpServiceConfig } from '@secureyeoman/shared';

/** Output of `show cdp neighbors detail` per reachable host. */
const devices = vi.hoisted(() => new Map<string, string>());
const contacted = vi.hoisted(() => [] as string[]);
const sent = vi.hoisted(() => [] as string[]);

vi.mock('ssh2', async () => {
  const { EventEmitter } = await import('node:events');
  class Client extends EventEmitter {
    private host = '';
    connect(opts: { host: string }) {
      this.host = opts.host;
      contacted.push(opts.host);
      const reachable = devices.has(opts.host);
      queueMicrotask(() =>
        reachable ? this.emit('ready') : this.emit('error', new Error('authentication failed'))
      );
    }
    end() {
      // nothing to close
    }
    exec(command: string, callback: (err: null, stream: unknown) => void) {
      sent.push(command);
      const stream = Object.assign(new EventEmitter(), { stderr: new EventEmitter() });
      callback(null, stream);
      stream.emit('data', Buffer.from(command.includes('cdp') ? devices.get(this.host)! : 'ok'));
      stream.emit('close');
    }
  }
  return { Client };
});

import { registerNetworkTools, shutdownNetworkTools } from './network-tools.js';

type Handler = (args: Record<string, unknown>) => Promise<{
  content: { text: string }[];
  isError?: boolean;
}>;

const neighbor = (name: string, ip: string) =>
  `Device ID: ${name}\nEntry address(es):\n  IP address: ${ip}\nPlatform: cisco C9300,\n` +
  `Interface: Gi1/0/1,  Port ID (outgoing port): Gi1/0/2\n`;

async function register(allowedNetworkTargets = ['10.0.0.0/24']): Promise<Map<string, Handler>> {
  const tools = new Map<string, Handler>();
  await registerNetworkTools(
    { registerTool: (name: string, _: unknown, h: Handler) => tools.set(name, h) } as never,
    { exposeNetworkTools: true, allowedNetworkTargets } as McpServiceConfig,
    {
      rateLimiter: { check: () => ({ allowed: true }) },
      inputValidator: { validate: () => ({ blocked: false }) },
      auditLogger: { wrap: (_n: string, _a: unknown, fn: () => unknown) => fn() },
      secretRedactor: { redact: (v: unknown) => v },
    } as never
  );
  return tools;
}

async function connect(tools: Map<string, Handler>): Promise<string> {
  const result = await tools.get('network_device_connect')!({ host: '10.0.0.1', username: 'ops' });
  return (JSON.parse(result.content[0]!.text) as { sessionId: string }).sessionId;
}

beforeEach(() => {
  devices.clear();
  devices.set('10.0.0.1', '');
  contacted.length = 0;
  sent.length = 0;
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterAll(() => {
  shutdownNetworkTools();
  vi.restoreAllMocks();
});

describe('target allowlist', () => {
  it.each([
    '10.0.1.1',
    '010.0.0.5', // 8.0.0.5 to the resolver
    '169.254.169.254',
    'victim.com/x.example.com',
    'victim.com',
  ])('network_device_connect does not contact %s', async (host) => {
    const tools = await register(['10.0.0.0/24', 'example.com']);
    const result = await tools.get('network_device_connect')!({ host, username: 'ops' });
    expect(result.isError).toBe(true);
    expect(contacted).toEqual([]);
  });

  it('refuses every target while the allowlist is empty', async () => {
    const tools = await register([]);
    const result = await tools.get('network_device_connect')!({ host: '10.0.0.1', username: 'o' });
    expect(result.isError).toBe(true);
    expect(contacted).toEqual([]);
  });

  it('applies to ping and traceroute from a device', async () => {
    const tools = await register();
    const sessionId = await connect(tools);
    for (const tool of ['network_ping_test', 'network_traceroute']) {
      const refused = await tools.get(tool)!({ sessionId, target: '192.168.7.7' });
      expect(refused.isError, tool).toBe(true);
      expect(refused.content[0]!.text, tool).toContain('MCP_ALLOWED_NETWORK_TARGETS');
      expect((await tools.get(tool)!({ sessionId, target: '10.0.0.9' })).isError).toBeUndefined();
    }
    expect(sent).toEqual(['ping 10.0.0.9 repeat 5', 'traceroute 10.0.0.9 ttl 1 30']);
  });
});

describe('read-only commands', () => {
  it.each([
    'configure terminal',
    'showdown',
    'show version\nconfigure terminal',
    'show version ; reload',
    'show running-config > tftp:10.0.0.2',
    'show running-config | redirect tftp://10.0.0.2/x',
    'show running-config | tee flash:x',
    'show running-config | include a | append flash:x',
    'show $(reboot)',
    'show `reboot`',
  ])('network_show_command does not send %j', async (command) => {
    const tools = await register();
    const sessionId = await connect(tools);
    const result = await tools.get('network_show_command')!({
      sessionId,
      commands: ['show version', command],
    });
    expect(result.isError).toBe(true);
    expect(sent).toEqual([]);
  });

  it('sends ordinary show commands with a filter', async () => {
    const tools = await register();
    const sessionId = await connect(tools);
    const commands = [
      'show version',
      'show running-config | include ^interface Gi1/0/1',
      'show logging | include %LINK-3-UPDOWN',
    ];
    const result = await tools.get('network_show_command')!({ sessionId, commands });
    expect(result.isError).toBeUndefined();
    expect(sent).toEqual(commands);
  });

  it('does not let a parameter of a read tool start a second command', async () => {
    const tools = await register();
    const sessionId = await connect(tools);
    const result = await tools.get('network_mac_table')!({ sessionId, vlan: '1\nreload' });
    expect(result.isError).toBe(true);
    expect(sent).toEqual([]);
  });
});

describe('network_topology_build', () => {
  const seed = (host: string) => ({ host, username: 'ops', password: 'pw' });

  it('is an error when no device could be queried', async () => {
    const tools = await register();
    const result = await tools.get('network_topology_build')!({ seeds: [seed('10.0.0.66')] });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('10.0.0.66: SSH connection failed');
  });

  it('names the devices it could not query and does not contact those out of scope', async () => {
    devices.set('10.0.0.1', neighbor('sw2', '10.0.0.2') + neighbor('isp', '203.0.113.9'));
    devices.set('10.0.0.2', neighbor('sw3', '10.0.0.3'));
    const tools = await register();
    const result = await tools.get('network_topology_build')!({
      seeds: [seed('10.0.0.1')],
      maxDepth: 3,
    });
    const graph = JSON.parse(result.content[0]!.text) as {
      nodes: { ip: string }[];
      failures: { host: string; error: string }[];
    };
    expect(contacted).toEqual(['10.0.0.1', '10.0.0.2', '10.0.0.3']);
    expect(graph.nodes.map((n) => n.ip).sort()).toEqual([
      '10.0.0.1',
      '10.0.0.2',
      '10.0.0.3',
      '203.0.113.9',
    ]);
    expect(graph.failures.map((f) => f.host)).toEqual(['10.0.0.3', '203.0.113.9']);
  });
});
