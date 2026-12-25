import { describe, it, expect, vi, afterEach } from 'vitest';
import { gatewayError, runCommand, type SentRequest } from '../__tests__/run-command.js';
import { statusCommand } from './status.js';

function createStreams() {
  let stdoutBuf = '';
  let stderrBuf = '';
  const stdout = {
    write: (s: string) => {
      stdoutBuf += s;
      return true;
    },
  } as NodeJS.WritableStream;
  const stderr = {
    write: (s: string) => {
      stderrBuf += s;
      return true;
    },
  } as NodeJS.WritableStream;
  return { stdout, stderr, getStdout: () => stdoutBuf, getStderr: () => stderrBuf };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

function mockFetchMultiple(responses: Record<string, object>) {
  return vi.fn().mockImplementation((url: string) => {
    const path = new URL(url).pathname;
    const data = responses[path] ?? {};
    return Promise.resolve({
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      json: async () => data,
      text: async () => JSON.stringify(data),
    });
  });
}

describe('status command — help', () => {
  it('shows help with --help flag', async () => {
    const { stdout, stderr, getStdout } = createStreams();
    const code = await statusCommand.run({ argv: ['--help'], stdout, stderr });
    expect(code).toBe(0);
    expect(getStdout()).toContain('--url');
    expect(getStdout()).toContain('--json');
  });
});

describe('status command — successful status', () => {
  it('displays human-readable status', async () => {
    vi.stubGlobal(
      'fetch',
      mockFetchMultiple({
        '/health': { status: 'ok', version: '1.0.0', uptime: 60000 },
        '/api/v1/soul/personality': { personality: { id: 'pers-1', name: 'Aria' } },
        '/api/v1/security/policy': { allowSubAgents: true },
        '/api/v1/agents/config': { allowedBySecurityPolicy: true },
      })
    );
    const { stdout, stderr, getStdout } = createStreams();
    const code = await statusCommand.run({ argv: [], stdout, stderr });
    expect(code).toBe(0);
    expect(getStdout()).toContain('1.0.0');
    expect(getStdout()).toContain('Aria');
  });

  it('outputs JSON with --json flag', async () => {
    vi.stubGlobal(
      'fetch',
      mockFetchMultiple({
        '/health': { status: 'ok', version: '1.0.0', uptime: 1000 },
        '/api/v1/soul/personality': { personality: null },
        '/api/v1/security/policy': { allowSubAgents: false },
        '/api/v1/agents/config': { allowedBySecurityPolicy: false },
      })
    );
    const { stdout, stderr, getStdout } = createStreams();
    const code = await statusCommand.run({ argv: ['--json'], stdout, stderr });
    expect(code).toBe(0);
    const body = JSON.parse(getStdout());
    expect(body.health.status).toBe('ok');
  });

  it('returns 1 when server status is not ok (json mode)', async () => {
    vi.stubGlobal(
      'fetch',
      mockFetchMultiple({
        '/health': { status: 'error', version: '1.0.0', uptime: 0 },
        '/api/v1/soul/personality': {},
        '/api/v1/security/policy': {},
        '/api/v1/agents/config': {},
      })
    );
    const { stdout, stderr } = createStreams();
    const code = await statusCommand.run({ argv: ['--json'], stdout, stderr });
    expect(code).toBe(1);
  });
});

describe('status command — unreachable server', () => {
  it('returns 1 when health endpoint not ok', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 503,
        headers: { get: () => 'application/json' },
        json: async () => ({}),
        text: async () => '{}',
      })
    );
    const { stdout, stderr, getStderr } = createStreams();
    const code = await statusCommand.run({ argv: [], stdout, stderr });
    expect(code).toBe(1);
    expect(getStderr()).toContain('No status from');
  });

  it('returns 1 when health call throws', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('connection refused')));
    const { stdout, stderr, getStderr } = createStreams();
    const code = await statusCommand.run({ argv: [], stdout, stderr });
    expect(code).toBe(1);
    expect(getStderr()).toContain('connection refused');
  });
});

describe('status command — partial responses', () => {
  it('handles null personality gracefully', async () => {
    vi.stubGlobal(
      'fetch',
      mockFetchMultiple({
        '/health': { status: 'ok', version: '2.0.0', uptime: 5000 },
        '/api/v1/soul/personality': { personality: null },
        '/api/v1/security/policy': { allowSubAgents: false },
        '/api/v1/agents/config': { allowedBySecurityPolicy: false },
      })
    );
    const { stdout, stderr, getStdout } = createStreams();
    const code = await statusCommand.run({ argv: [], stdout, stderr });
    expect(code).toBe(0);
    expect(getStdout()).toContain('None');
  });
});

describe('status command — against the answers of the gateway', () => {
  const health = { status: 'ok', version: '1.0.0', uptime: 1000, checks: { database: true } };
  const gateway = ({ path, headers }: SentRequest) => {
    if (path === '/health') return health;
    if (path === '/health/deep') {
      return Response.json(
        {
          status: 'partial',
          components: {
            database: { ok: true, detail: '2ms' },
            intent: { ok: false, detail: 'not configured' },
          },
          memory: { rss: 2048, heapUsed: 1024, heapTotal: 1024, external: 0 },
        },
        { status: 207 }
      );
    }
    if (headers.Authorization !== 'Bearer jwt') {
      return gatewayError(401, 'Unauthorized', 'Missing authentication credentials');
    }
    if (path === '/api/v1/soul/personality') return { personality: { id: 'p-1', name: 'Aria' } };
    if (path === '/api/v1/security/policy') return { allowSubAgents: true };
    return { config: {}, allowedBySecurityPolicy: true };
  };

  it('sends the token to the routes that need one', async () => {
    const { out, err } = await runCommand(statusCommand, ['--token', 'jwt'], gateway);
    expect(out).toContain('Aria');
    expect(out).toMatch(/Sub-Agents:\s+Enabled/);
    expect(err).toBe('');
  });

  it('does not present settings that it may not read as switched off', async () => {
    const { code, out, err } = await runCommand(statusCommand, [], gateway);
    expect(code).toBe(0);
    expect(out).toMatch(/Sub-Agents:\s+unknown/);
    expect(out).toMatch(/Policy:\s+unknown/);
    expect(out).toMatch(/Personality:\s+unknown/);
    expect(err).toContain('Pass --token or set SECUREYEOMAN_TOKEN');
  });

  it('shows the components of the profile', async () => {
    const { out } = await runCommand(statusCommand, ['--profile', '--token', 'jwt'], gateway);
    expect(out).toMatch(/database\s+ok — 2ms/);
    expect(out).toMatch(/intent\s+failed — not configured/);
    expect(out).toContain('2.0 KB');
    expect(out).not.toContain('undefined');
  });

  it('has the profile in the JSON', async () => {
    const { out } = await runCommand(
      statusCommand,
      ['--profile', '--json', '--token', 'jwt'],
      gateway
    );
    expect(JSON.parse(out).profile.components.database.ok).toBe(true);
  });

  it('shows an unhealthy server, which answers 503, as reached', async () => {
    const { code, out } = await runCommand(statusCommand, ['--token', 'jwt'], (request) =>
      request.path === '/health'
        ? Response.json({ ...health, status: 'error', version: '9.9.9' }, { status: 503 })
        : gateway(request)
    );
    expect(code).toBe(1);
    expect(out).toContain('9.9.9');
    expect(out).toMatch(/Status:\s+ERROR/);
  });
});
