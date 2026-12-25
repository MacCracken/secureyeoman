import { describe, it, expect, vi, afterEach } from 'vitest';
import { gatewayError, runCommand } from '../__tests__/run-command.js';
import { policyCommand } from './policy.js';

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
  return {
    stdout,
    stderr,
    getStdout: () => stdoutBuf,
    getStderr: () => stderrBuf,
  };
}

function mockFetch(data: unknown, status = 200) {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: status >= 200 && status < 300,
      status,
      headers: { get: () => 'application/json' },
      json: async () => data,
    })
  );
}

const MOCK_POLICY = {
  allowSubAgents: false,
  allowA2A: false,
  allowSwarms: false,
  allowExtensions: false,
  allowExecution: true,
  allowProactive: false,
  allowExperiments: false,
  allowStorybook: false,
  allowMultimodal: false,
  allowDynamicTools: false,
  sandboxDynamicTools: true,
};

describe('policy command', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('get outputs all policy fields in human-readable format', async () => {
    mockFetch(MOCK_POLICY);
    const { stdout, stderr, getStdout } = createStreams();
    const code = await policyCommand.run({ argv: ['get'], stdout, stderr });
    expect(code).toBe(0);
    expect(getStdout()).toContain('allowDynamicTools');
    expect(getStdout()).toContain('sandboxDynamicTools');
    expect(getStdout()).toContain('allowSubAgents');
    expect(getStdout()).toContain('disabled');
    expect(getStdout()).toContain('enabled');
  });

  it('get --json outputs raw JSON object', async () => {
    mockFetch(MOCK_POLICY);
    const { stdout, stderr, getStdout } = createStreams();
    const code = await policyCommand.run({ argv: ['--json', 'get'], stdout, stderr });
    expect(code).toBe(0);
    const parsed = JSON.parse(getStdout()) as Record<string, boolean>;
    expect(parsed.allowDynamicTools).toBe(false);
    expect(parsed.sandboxDynamicTools).toBe(true);
    expect(parsed.allowExecution).toBe(true);
  });

  it('set allowDynamicTools true calls PATCH /security/policy with { allowDynamicTools: true }', async () => {
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      json: async () => ({ ...MOCK_POLICY, allowDynamicTools: true }),
    });
    vi.stubGlobal('fetch', fetchSpy);
    const { stdout, stderr, getStdout } = createStreams();
    const code = await policyCommand.run({
      argv: ['set', 'allowDynamicTools', 'true'],
      stdout,
      stderr,
    });
    expect(code).toBe(0);
    const call = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(call[1].body).toBe(JSON.stringify({ allowDynamicTools: true }));
    expect(getStdout()).toContain('allowDynamicTools set to true');
  });

  it('dynamic-tools enable calls PATCH with { allowDynamicTools: true }', async () => {
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      json: async () => ({ ...MOCK_POLICY, allowDynamicTools: true }),
    });
    vi.stubGlobal('fetch', fetchSpy);
    const { stdout, stderr, getStdout } = createStreams();
    const code = await policyCommand.run({ argv: ['dynamic-tools', 'enable'], stdout, stderr });
    expect(code).toBe(0);
    const call = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(call[1].body).toBe(JSON.stringify({ allowDynamicTools: true }));
    expect(getStdout()).toContain('enabled');
  });

  it('dynamic-tools disable calls PATCH with { allowDynamicTools: false }', async () => {
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      json: async () => ({ ...MOCK_POLICY, allowDynamicTools: false }),
    });
    vi.stubGlobal('fetch', fetchSpy);
    const { stdout, stderr, getStdout } = createStreams();
    const code = await policyCommand.run({ argv: ['dynamic-tools', 'disable'], stdout, stderr });
    expect(code).toBe(0);
    const call = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(call[1].body).toBe(JSON.stringify({ allowDynamicTools: false }));
    expect(getStdout()).toContain('disabled');
  });

  it('dynamic-tools sandbox enable calls PATCH with { sandboxDynamicTools: true }', async () => {
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      json: async () => ({ ...MOCK_POLICY, sandboxDynamicTools: true }),
    });
    vi.stubGlobal('fetch', fetchSpy);
    const { stdout, stderr, getStdout } = createStreams();
    const code = await policyCommand.run({
      argv: ['dynamic-tools', 'sandbox', 'enable'],
      stdout,
      stderr,
    });
    expect(code).toBe(0);
    const call = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(call[1].body).toBe(JSON.stringify({ sandboxDynamicTools: true }));
    expect(getStdout()).toContain('enabled');
  });

  it('dynamic-tools personality enable calls PATCH personality endpoint with allowDynamicTools:true', async () => {
    const fetchSpy = vi
      .fn()
      // First call: GET personality
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => ({
          personalities: [
            {
              id: 'p1',
              name: 'Friday',
              body: { creationConfig: { allowDynamicTools: false, subAgents: false } },
            },
          ],
          total: 1,
        }),
      })
      // Second call: PUT personality
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => ({
          personality: {
            id: 'p1',
            body: { creationConfig: { allowDynamicTools: true, subAgents: false } },
          },
        }),
      });
    vi.stubGlobal('fetch', fetchSpy);
    const { stdout, stderr, getStdout } = createStreams();
    const code = await policyCommand.run({
      argv: ['dynamic-tools', 'personality', 'enable', '--personality-id', 'p1'],
      stdout,
      stderr,
    });
    expect(code).toBe(0);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const putCall = fetchSpy.mock.calls[1] as [string, RequestInit];
    expect(putCall[0]).toContain('/api/v1/soul/personalities/p1');
    expect(putCall[1].method).toBe('PUT');
    const body = JSON.parse(putCall[1].body as string) as {
      body: { creationConfig: { allowDynamicTools: boolean } };
    };
    expect(body.body.creationConfig.allowDynamicTools).toBe(true);
    expect(getStdout()).toContain('enabled');
  });

  it('unknown action writes to stderr and returns exit code 1', async () => {
    const { stdout, stderr, getStderr } = createStreams();
    const code = await policyCommand.run({ argv: ['bogus-action'], stdout, stderr });
    expect(code).toBe(1);
    expect(getStderr()).toContain('Unknown action');
  });

  // ── Phase 94: Additional edge case tests ──────────────────────────────────

  it('prints help when no arguments provided', async () => {
    const { stdout, stderr, getStdout } = createStreams();
    const code = await policyCommand.run({ argv: [], stdout, stderr });
    expect(code).toBe(0);
    expect(getStdout()).toContain('Usage:');
    expect(getStdout()).toContain('dynamic-tools');
  });

  it('prints help with -h flag', async () => {
    const { stdout, stderr, getStdout } = createStreams();
    const code = await policyCommand.run({ argv: ['-h'], stdout, stderr });
    expect(code).toBe(0);
    expect(getStdout()).toContain('Usage:');
  });

  it('get returns 1 when API returns error', async () => {
    mockFetch({ error: 'Unauthorized' }, 401);
    const { stdout, stderr, getStderr } = createStreams();
    const code = await policyCommand.run({ argv: ['get'], stdout, stderr });
    expect(code).toBe(1);
    expect(getStderr()).toContain('Failed to get security policy');
  });

  it('set returns 1 when missing flag argument', async () => {
    const { stdout, stderr, getStderr } = createStreams();
    const code = await policyCommand.run({ argv: ['set'], stdout, stderr });
    expect(code).toBe(1);
    expect(getStderr()).toContain('Usage');
  });

  it('set returns 1 when flag is unknown', async () => {
    const { stdout, stderr, getStderr } = createStreams();
    const code = await policyCommand.run({ argv: ['set', 'unknownFlag', 'true'], stdout, stderr });
    expect(code).toBe(1);
    expect(getStderr()).toContain('Unknown policy flag');
    expect(getStderr()).toContain('Valid flags');
  });

  it('set returns 1 when value is neither true nor false', async () => {
    const { stdout, stderr, getStderr } = createStreams();
    const code = await policyCommand.run({
      argv: ['set', 'allowSubAgents', 'yes'],
      stdout,
      stderr,
    });
    expect(code).toBe(1);
    expect(getStderr()).toContain('Value must be "true" or "false"');
  });

  it('set returns 1 when API returns error', async () => {
    mockFetch({ error: 'Permission denied' }, 403);
    const { stdout, stderr, getStderr } = createStreams();
    const code = await policyCommand.run({
      argv: ['set', 'allowSubAgents', 'true'],
      stdout,
      stderr,
    });
    expect(code).toBe(1);
    expect(getStderr()).toContain('Failed to update policy');
  });

  it('set --json outputs raw JSON on success', async () => {
    mockFetch({ ...MOCK_POLICY, allowSubAgents: true });
    const { stdout, stderr, getStdout } = createStreams();
    const code = await policyCommand.run({
      argv: ['--json', 'set', 'allowSubAgents', 'true'],
      stdout,
      stderr,
    });
    expect(code).toBe(0);
    const parsed = JSON.parse(getStdout());
    expect(parsed.allowSubAgents).toBe(true);
  });

  it('dynamic-tools get --json returns DTC subset', async () => {
    mockFetch(MOCK_POLICY);
    const { stdout, stderr, getStdout } = createStreams();
    const code = await policyCommand.run({
      argv: ['--json', 'dynamic-tools', 'get'],
      stdout,
      stderr,
    });
    expect(code).toBe(0);
    const parsed = JSON.parse(getStdout());
    expect(typeof parsed.allowDynamicTools).toBe('boolean');
    expect(typeof parsed.sandboxDynamicTools).toBe('boolean');
  });

  it('dynamic-tools get returns 1 when API fails', async () => {
    mockFetch({ error: 'err' }, 500);
    const { stdout, stderr, getStderr } = createStreams();
    const code = await policyCommand.run({ argv: ['dynamic-tools', 'get'], stdout, stderr });
    expect(code).toBe(1);
    expect(getStderr()).toContain('Failed to get policy');
  });

  it('dynamic-tools unknown subcommand returns 1', async () => {
    const { stdout, stderr, getStderr } = createStreams();
    const code = await policyCommand.run({ argv: ['dynamic-tools', 'bogus'], stdout, stderr });
    expect(code).toBe(1);
    expect(getStderr()).toContain('Usage');
  });

  it('dynamic-tools sandbox with invalid arg returns 1', async () => {
    const { stdout, stderr, getStderr } = createStreams();
    const code = await policyCommand.run({
      argv: ['dynamic-tools', 'sandbox', 'bogus'],
      stdout,
      stderr,
    });
    expect(code).toBe(1);
    expect(getStderr()).toContain('Usage');
  });

  it('dynamic-tools sandbox disable calls PATCH with sandboxDynamicTools: false', async () => {
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      json: async () => ({ ...MOCK_POLICY, sandboxDynamicTools: false }),
    });
    vi.stubGlobal('fetch', fetchSpy);
    const { stdout, stderr, getStdout } = createStreams();
    const code = await policyCommand.run({
      argv: ['dynamic-tools', 'sandbox', 'disable'],
      stdout,
      stderr,
    });
    expect(code).toBe(0);
    const call = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(call[1].body).toBe(JSON.stringify({ sandboxDynamicTools: false }));
    expect(getStdout()).toContain('disabled');
  });

  it('dynamic-tools sandbox returns 1 when API fails', async () => {
    mockFetch({ error: 'forbidden' }, 403);
    const { stdout, stderr, getStderr } = createStreams();
    const code = await policyCommand.run({
      argv: ['dynamic-tools', 'sandbox', 'enable'],
      stdout,
      stderr,
    });
    expect(code).toBe(1);
    expect(getStderr()).toContain('Failed to update policy');
  });

  it('dynamic-tools enable --json outputs raw JSON', async () => {
    mockFetch({ ...MOCK_POLICY, allowDynamicTools: true });
    const { stdout, stderr, getStdout } = createStreams();
    const code = await policyCommand.run({
      argv: ['--json', 'dynamic-tools', 'enable'],
      stdout,
      stderr,
    });
    expect(code).toBe(0);
    const parsed = JSON.parse(getStdout());
    expect(parsed.allowDynamicTools).toBe(true);
  });

  it('dynamic-tools enable returns 1 when API fails', async () => {
    mockFetch({ error: 'err' }, 500);
    const { stdout, stderr, getStderr } = createStreams();
    const code = await policyCommand.run({ argv: ['dynamic-tools', 'enable'], stdout, stderr });
    expect(code).toBe(1);
    expect(getStderr()).toContain('Failed to update policy');
  });

  it('dynamic-tools personality without action returns 1', async () => {
    const { stdout, stderr, getStderr } = createStreams();
    const code = await policyCommand.run({
      argv: ['dynamic-tools', 'personality'],
      stdout,
      stderr,
    });
    expect(code).toBe(1);
    expect(getStderr()).toContain('Usage');
  });

  it('dynamic-tools personality get returns DTC status for active personality', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => ({
          personality: { id: 'p1', body: { creationConfig: { allowDynamicTools: true } } },
        }),
      })
    );
    const { stdout, stderr, getStdout } = createStreams();
    const code = await policyCommand.run({
      argv: ['dynamic-tools', 'personality', 'get'],
      stdout,
      stderr,
    });
    expect(code).toBe(0);
    expect(getStdout()).toContain('enabled');
  });

  it('dynamic-tools personality get --json outputs JSON', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => ({
          personality: { id: 'p1', body: { creationConfig: { allowDynamicTools: false } } },
        }),
      })
    );
    const { stdout, stderr, getStdout } = createStreams();
    const code = await policyCommand.run({
      argv: ['--json', 'dynamic-tools', 'personality', 'get'],
      stdout,
      stderr,
    });
    expect(code).toBe(0);
    const parsed = JSON.parse(getStdout());
    expect(parsed.allowDynamicTools).toBe(false);
  });

  it('dynamic-tools personality returns 1 when personality resolution fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 404,
        headers: { get: () => 'application/json' },
        json: async () => ({ error: 'Not found' }),
      })
    );
    const { stdout, stderr, getStderr } = createStreams();
    const code = await policyCommand.run({
      argv: ['dynamic-tools', 'personality', 'get'],
      stdout,
      stderr,
    });
    expect(code).toBe(1);
    expect(getStderr()).toContain('Failed to fetch the active personality: Not found');
  });

  it('dynamic-tools personality invalid action returns 1', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => ({ personality: { id: 'p1', body: {} } }),
      })
    );
    const { stdout, stderr, getStderr } = createStreams();
    const code = await policyCommand.run({
      argv: ['dynamic-tools', 'personality', 'bogus'],
      stdout,
      stderr,
    });
    expect(code).toBe(1);
    expect(getStderr()).toContain('Usage');
  });

  it('dynamic-tools personality disable calls PUT with allowDynamicTools: false', async () => {
    const fetchSpy = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => ({
          personality: { id: 'p1', body: { creationConfig: { allowDynamicTools: true } } },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => ({
          personality: { id: 'p1', body: { creationConfig: { allowDynamicTools: false } } },
        }),
      });
    vi.stubGlobal('fetch', fetchSpy);
    const { stdout, stderr, getStdout } = createStreams();
    const code = await policyCommand.run({
      argv: ['dynamic-tools', 'personality', 'disable'],
      stdout,
      stderr,
    });
    expect(code).toBe(0);
    expect(getStdout()).toContain('disabled');
    const putCall = fetchSpy.mock.calls[1] as [string, RequestInit];
    expect(putCall[0]).toContain('/api/v1/soul/personalities/p1');
    const body = JSON.parse(putCall[1].body as string) as {
      body: { creationConfig: { allowDynamicTools: boolean } };
    };
    expect(body.body.creationConfig.allowDynamicTools).toBe(false);
  });

  it('dynamic-tools personality update returns 1 when PUT fails', async () => {
    const fetchSpy = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => ({ personality: { id: 'p1', body: {} } }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 500,
        headers: { get: () => 'application/json' },
        json: async () => ({ error: 'Internal error' }),
      });
    vi.stubGlobal('fetch', fetchSpy);
    const { stdout, stderr, getStderr } = createStreams();
    const code = await policyCommand.run({
      argv: ['dynamic-tools', 'personality', 'enable'],
      stdout,
      stderr,
    });
    expect(code).toBe(1);
    expect(getStderr()).toContain('Failed to update personality');
  });

  it('catches exception and returns 1 on network error', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Connection refused')));
    const { stdout, stderr, getStderr } = createStreams();
    const code = await policyCommand.run({ argv: ['get'], stdout, stderr });
    expect(code).toBe(1);
    expect(getStderr()).toContain('Connection refused');
  });

  it('dynamic-tools sandbox --json returns JSON on success', async () => {
    mockFetch({ ...MOCK_POLICY, sandboxDynamicTools: true });
    const { stdout, stderr, getStdout } = createStreams();
    const code = await policyCommand.run({
      argv: ['--json', 'dynamic-tools', 'sandbox', 'enable'],
      stdout,
      stderr,
    });
    expect(code).toBe(0);
    const parsed = JSON.parse(getStdout());
    expect(typeof parsed.sandboxDynamicTools).toBe('boolean');
  });

  it('dynamic-tools personality disable --json returns JSON on success', async () => {
    const fetchSpy = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => ({
          personality: { id: 'p1', body: { creationConfig: { allowDynamicTools: true } } },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => ({
          personality: { id: 'p1', body: { creationConfig: { allowDynamicTools: false } } },
        }),
      });
    vi.stubGlobal('fetch', fetchSpy);
    const { stdout, stderr, getStdout } = createStreams();
    const code = await policyCommand.run({
      argv: ['--json', 'dynamic-tools', 'personality', 'disable'],
      stdout,
      stderr,
    });
    expect(code).toBe(0);
    const parsed = JSON.parse(getStdout());
    expect(parsed.personality.id).toBe('p1');
  });

  it('get also shows the settings that are no flags', async () => {
    const { out } = await runCommand(policyCommand, ['get'], () => ({
      ...MOCK_POLICY,
      allowDesktopControl: true,
      promptGuardMode: 'warn',
      contentGuardrailsBlockList: [],
    }));
    expect(out).toMatch(/^allowDesktopControl +enabled$/m);
    expect(out).toMatch(/^promptGuardMode +warn$/m);
    expect(out).toMatch(/^contentGuardrailsBlockList +\(none\)$/m);
  });

  it.each(['allowKnowledgeBase', 'allowSimulation'])('set knows the flag %s', async (flag) => {
    const { code, requests } = await runCommand(
      policyCommand,
      ['set', flag, 'false'],
      () => MOCK_POLICY
    );
    expect(code).toBe(0);
    expect(requests).toMatchObject([
      { method: 'PATCH', path: '/api/v1/security/policy', body: { [flag]: false } },
    ]);
  });

  it.each([
    [['get']],
    [['set', 'allowSubAgents', 'true']],
    [['dynamic-tools', 'get']],
    [['dynamic-tools', 'enable']],
    [['dynamic-tools', 'sandbox', 'enable']],
    [['dynamic-tools', 'personality', 'get']],
    [['dynamic-tools', 'personality', 'get', '--personality-id', 'p1']],
  ])('prints why the server refused %j', async (argv) => {
    const { code, err } = await runCommand(policyCommand, argv, () =>
      gatewayError(403, 'Forbidden', 'Missing permission')
    );
    expect(code).toBe(1);
    expect(err).toContain('Missing permission (HTTP 403)');
  });

  it('dynamic-tools personality says that none is active', async () => {
    const { code, err } = await runCommand(
      policyCommand,
      ['dynamic-tools', 'personality', 'enable'],
      () => ({ personality: null })
    );
    expect(code).toBe(1);
    expect(err).toContain('No personality is active');
  });

  it('get shows "unknown" for undefined policy fields', async () => {
    mockFetch({}); // empty policy — all fields undefined
    const { stdout, stderr, getStdout } = createStreams();
    const code = await policyCommand.run({ argv: ['get'], stdout, stderr });
    expect(code).toBe(0);
    expect(getStdout()).toContain('unknown');
  });
});
