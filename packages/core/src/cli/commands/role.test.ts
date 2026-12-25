import { describe, it, expect, vi, afterEach } from 'vitest';
import { roleCommand } from './role.js';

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

function mockFetch(data: object, ok = true, status = 200) {
  return vi.fn().mockResolvedValue({
    ok,
    status,
    headers: { get: () => 'application/json' },
    json: async () => data,
    text: async () => JSON.stringify(data),
  });
}

/** Runs the command against one stubbed answer, returning also the request that it sent. */
async function run(argv: string[], data: object = {}, ok = true, status = 200) {
  const fetchMock = mockFetch(data, ok, status);
  vi.stubGlobal('fetch', fetchMock);
  const { stdout, stderr, getStdout, getStderr } = createStreams();
  const code = await roleCommand.run({ argv, stdout, stderr });
  const [url, init] = (fetchMock.mock.calls[0] ?? []) as [string?, RequestInit?];
  return { code, out: getStdout(), err: getStderr(), url, init };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('role command — common behaviour', () => {
  it.each([
    [['list'], { roles: [] }],
    [['create', '--name', 'n', '--permissions', 'a:b'], { role: { id: 'role_n', name: 'n' } }],
    [['delete', 'role_n'], { message: 'Role deleted' }],
    [['assign', '--user', 'u', '--role', 'r'], { assignment: { userId: 'u', roleId: 'r' } }],
    [['revoke', '--user', 'u'], { message: 'Assignment revoked' }],
    [['assignments'], { assignments: [] }],
  ])('sends the token with %j', async (argv, data) => {
    const { code, init } = await run([...argv, '--token', 'tok'], data);
    expect(code).toBe(0);
    expect(init?.headers).toMatchObject({ Authorization: 'Bearer tok' });
  });

  it.each([
    [['create', '--name', 'n', '--permissions', 'a:b'], { role: { id: 'role_n', name: 'n' } }],
    [['delete', 'role_n'], { message: 'Role deleted' }],
    [['assign', '--user', 'u', '--role', 'r'], { assignment: { userId: 'u', roleId: 'r' } }],
    [['revoke', '--user', 'u'], { message: 'Assignment revoked' }],
  ])('prints only JSON for %j --json', async (argv, data) => {
    const { code, out } = await run([...argv, '--json'], data);
    expect(code).toBe(0);
    expect(() => JSON.parse(out) as unknown).not.toThrow();
  });

  it('shows its help', async () => {
    const { code, out, url } = await run(['--help']);
    expect(code).toBe(0);
    expect(out).toContain('--permissions');
    expect(url).toBeUndefined();
  });

  it('says why a request failed', async () => {
    const { code, err } = await run(
      ['delete', 'role_admin'],
      { error: 'Forbidden', message: 'Cannot delete built-in roles', statusCode: 403 },
      false,
      403
    );
    expect(code).toBe(1);
    expect(err).toBe('Error: Cannot delete built-in roles (HTTP 403)\n');
  });

  it('returns 1 when the server cannot be reached', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('fetch failed')));
    const { stdout, stderr, getStderr } = createStreams();
    expect(await roleCommand.run({ argv: ['list'], stdout, stderr })).toBe(1);
    expect(getStderr()).toContain('Connection refused');
  });
});

describe('role command — list', () => {
  it('lists roles in table format by default', async () => {
    vi.stubGlobal(
      'fetch',
      mockFetch({
        roles: [
          {
            id: 'role-1',
            name: 'admin',
            isBuiltin: true,
            permissions: [{ resource: 'chat', actions: ['read', 'write'] }],
          },
        ],
      })
    );
    const { stdout, stderr, getStdout } = createStreams();
    const code = await roleCommand.run({ argv: ['list'], stdout, stderr });
    expect(code).toBe(0);
    expect(getStdout()).toContain('admin');
    expect(getStdout()).toContain('chat:read, chat:write');
  });

  it.each([
    [{ isBuiltin: true }, 'yes'],
    [{ isBuiltin: false }, 'no'],
    // The rows of sy-core.
    [{ isSystem: true }, 'yes'],
    [{ isSystem: false }, 'no'],
  ])('shows a role with %j as built-in: %s', async (mark, shown) => {
    const { out } = await run(['list'], {
      roles: [{ id: 'role_x', name: 'X', permissions: [], ...mark }],
    });
    expect(out).toMatch(new RegExp(`role_x +X +${shown}\\b`));
  });

  it('lists the permissions as both servers send them, one action each', async () => {
    const { out } = await run(['list'], {
      roles: [
        {
          id: 'role_x',
          name: 'X',
          isBuiltin: false,
          permissions: [
            { resource: 'chat', action: 'read' },
            { resource: 'chat', action: 'write' },
          ],
        },
      ],
    });
    expect(out).toContain('chat:read, chat:write');
  });

  it('outputs JSON with --json flag', async () => {
    const roles = [{ id: 'role-1', name: 'admin', isBuiltin: true, permissions: [] }];
    vi.stubGlobal('fetch', mockFetch({ roles }));
    const { stdout, stderr, getStdout } = createStreams();
    const code = await roleCommand.run({ argv: ['list', '--json'], stdout, stderr });
    expect(code).toBe(0);
    expect(JSON.parse(getStdout())[0].name).toBe('admin');
  });

  it('defaults to list when no subcommand given', async () => {
    vi.stubGlobal('fetch', mockFetch({ roles: [] }));
    const { stdout, stderr } = createStreams();
    const code = await roleCommand.run({ argv: [], stdout, stderr });
    expect(code).toBe(0);
  });

  it('returns 1 on API error', async () => {
    vi.stubGlobal('fetch', mockFetch({ error: 'unauthorized' }, false, 401));
    const { stdout, stderr, getStderr } = createStreams();
    const code = await roleCommand.run({ argv: ['list'], stdout, stderr });
    expect(code).toBe(1);
    expect(getStderr()).toContain('Error');
  });
});

describe('role command — create', () => {
  it('creates a role', async () => {
    vi.stubGlobal('fetch', mockFetch({ role: { id: 'role-new', name: 'editor' } }));
    const { stdout, stderr, getStdout } = createStreams();
    const code = await roleCommand.run({
      argv: ['create', '--name', 'editor', '--permissions', 'chat:read,chat:write'],
      stdout,
      stderr,
    });
    expect(code).toBe(0);
    expect(getStdout()).toContain('Created role');
  });

  it('sends the actions of a resource as a list', async () => {
    const { init } = await run(
      ['create', '--name', 'Editor', '--permissions', 'chat:read, chat:write,brain'],
      { role: { id: 'role_editor', name: 'Editor' } },
      true,
      201
    );
    expect(JSON.parse(init?.body as string)).toEqual({
      name: 'Editor',
      permissions: [
        { resource: 'chat', actions: ['read', 'write'] },
        { resource: 'brain', actions: ['*'] },
      ],
    });
  });

  it('reads the bare role of sy-core', async () => {
    const { code, out } = await run(
      ['create', '--name', 'editor', '--permissions', 'chat:read'],
      { id: '0193', name: 'editor', permissions: [], isSystem: false },
      true,
      201
    );
    expect(code).toBe(0);
    expect(out).toContain('0193 (editor)');
  });

  it('returns 1 when --name missing', async () => {
    const { stdout, stderr, getStderr } = createStreams();
    const code = await roleCommand.run({
      argv: ['create', '--permissions', 'chat:read'],
      stdout,
      stderr,
    });
    expect(code).toBe(1);
    expect(getStderr()).toContain('--name is required');
  });

  it('returns 1 when --permissions missing', async () => {
    const { stdout, stderr, getStderr } = createStreams();
    const code = await roleCommand.run({ argv: ['create', '--name', 'editor'], stdout, stderr });
    expect(code).toBe(1);
    expect(getStderr()).toContain('--permissions is required');
  });

  it('returns 1 on API error', async () => {
    vi.stubGlobal('fetch', mockFetch({ error: 'conflict' }, false, 409));
    const { stdout, stderr, getStderr } = createStreams();
    const code = await roleCommand.run({
      argv: ['create', '--name', 'dup', '--permissions', 'x:y'],
      stdout,
      stderr,
    });
    expect(code).toBe(1);
    expect(getStderr()).toContain('Error');
  });
});

describe('role command — delete', () => {
  it('deletes a role', async () => {
    vi.stubGlobal('fetch', mockFetch({}));
    const { stdout, stderr, getStdout } = createStreams();
    const code = await roleCommand.run({ argv: ['delete', 'role-1'], stdout, stderr });
    expect(code).toBe(0);
    expect(getStdout()).toContain('Deleted role');
  });

  it('returns 1 when no role ID provided', async () => {
    const { stdout, stderr, getStderr } = createStreams();
    const code = await roleCommand.run({ argv: ['delete'], stdout, stderr });
    expect(code).toBe(1);
    expect(getStderr()).toContain('role ID argument is required');
  });

  it('returns 1 on API error', async () => {
    vi.stubGlobal('fetch', mockFetch({}, false, 404));
    const { stdout, stderr, getStderr } = createStreams();
    const code = await roleCommand.run({ argv: ['delete', 'missing'], stdout, stderr });
    expect(code).toBe(1);
    expect(getStderr()).toContain('Error');
  });
});

describe('role command — assign', () => {
  it('assigns a role to a user', async () => {
    vi.stubGlobal('fetch', mockFetch({ assignment: {} }));
    const { stdout, stderr, getStdout } = createStreams();
    const code = await roleCommand.run({
      argv: ['assign', '--user', 'user-1', '--role', 'role-1'],
      stdout,
      stderr,
    });
    expect(code).toBe(0);
    expect(getStdout()).toContain('Assigned role');
  });

  it('returns 1 when --user missing', async () => {
    const { stdout, stderr, getStderr } = createStreams();
    const code = await roleCommand.run({ argv: ['assign', '--role', 'role-1'], stdout, stderr });
    expect(code).toBe(1);
    expect(getStderr()).toContain('--user is required');
  });

  it('returns 1 when --role missing', async () => {
    const { stdout, stderr, getStderr } = createStreams();
    const code = await roleCommand.run({ argv: ['assign', '--user', 'user-1'], stdout, stderr });
    expect(code).toBe(1);
    expect(getStderr()).toContain('--role is required');
  });

  it('returns 1 on API error', async () => {
    vi.stubGlobal('fetch', mockFetch({}, false, 409));
    const { stdout, stderr, getStderr } = createStreams();
    const code = await roleCommand.run({
      argv: ['assign', '--user', 'u', '--role', 'r'],
      stdout,
      stderr,
    });
    expect(code).toBe(1);
    expect(getStderr()).toContain('Error');
  });
});

describe('role command — revoke', () => {
  it('revokes a role assignment', async () => {
    vi.stubGlobal('fetch', mockFetch({}));
    const { stdout, stderr, getStdout } = createStreams();
    const code = await roleCommand.run({ argv: ['revoke', '--user', 'user-1'], stdout, stderr });
    expect(code).toBe(0);
    expect(getStdout()).toContain('Revoked');
  });

  it('returns 1 when --user missing', async () => {
    const { stdout, stderr, getStderr } = createStreams();
    const code = await roleCommand.run({ argv: ['revoke'], stdout, stderr });
    expect(code).toBe(1);
    expect(getStderr()).toContain('--user is required');
  });

  it('returns 1 on API error', async () => {
    vi.stubGlobal('fetch', mockFetch({}, false, 404));
    const { stdout, stderr, getStderr } = createStreams();
    const code = await roleCommand.run({ argv: ['revoke', '--user', 'missing'], stdout, stderr });
    expect(code).toBe(1);
    expect(getStderr()).toContain('Error');
  });
});

describe('role command — assignments', () => {
  it('lists assignments in table format', async () => {
    vi.stubGlobal(
      'fetch',
      mockFetch({
        assignments: [{ userId: 'user-1', roleId: 'role-1' }],
      })
    );
    const { stdout, stderr, getStdout } = createStreams();
    const code = await roleCommand.run({ argv: ['assignments'], stdout, stderr });
    expect(code).toBe(0);
    expect(getStdout()).toContain('user-1');
  });

  it('outputs JSON with --json flag', async () => {
    const assignments = [{ userId: 'user-1', roleId: 'role-1' }];
    vi.stubGlobal('fetch', mockFetch({ assignments }));
    const { stdout, stderr, getStdout } = createStreams();
    const code = await roleCommand.run({ argv: ['assignments', '--json'], stdout, stderr });
    expect(code).toBe(0);
    expect(JSON.parse(getStdout())[0].userId).toBe('user-1');
  });

  it('returns 1 on API error', async () => {
    vi.stubGlobal('fetch', mockFetch({}, false, 500));
    const { stdout, stderr, getStderr } = createStreams();
    const code = await roleCommand.run({ argv: ['assignments'], stdout, stderr });
    expect(code).toBe(1);
    expect(getStderr()).toContain('Error');
  });
});

describe('role command — unknown action', () => {
  it('returns 1 for unknown action', async () => {
    const { stdout, stderr, getStderr } = createStreams();
    const code = await roleCommand.run({ argv: ['unknown'], stdout, stderr });
    expect(code).toBe(1);
    expect(getStderr()).toContain('Unknown action');
  });
});
