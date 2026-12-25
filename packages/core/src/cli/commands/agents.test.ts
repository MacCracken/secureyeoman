import { describe, expect, it } from 'vitest';
import { gatewayError, runCommand, type Answer } from '../__tests__/run-command.js';
import { agentsCommand } from './agents.js';

/** As gateway/server.ts answers: allowBinaryAgents is in neither route. */
function gateway(): Answer {
  const policy = {
    allowSubAgents: false,
    allowA2A: true,
    allowSwarms: false,
    allowExtensions: false,
  };
  return ({ method, path, body }) => {
    if (path !== '/api/v1/security/policy') return undefined;
    if (method === 'GET') return policy;
    const known = Object.entries(body as object).filter(([key]) => key in policy);
    if (known.length === 0) return gatewayError(400, 'Bad Request', 'No valid fields provided');
    return Object.assign(policy, Object.fromEntries(known));
  };
}

describe('agents', () => {
  it.each([[], ['--help'], ['-h']])('shows help (%#)', async (...argv) => {
    const { code, out } = await runCommand(agentsCommand, argv);
    expect(code).toBe(0);
    expect(out).toContain('Subcommands');
    expect(out).toContain('SECUREYEOMAN_TOKEN');
    // The server keeps the changes in its database.
    expect(out).not.toContain('not persisted');
  });

  it('shows the flags', async () => {
    const { code, out, requests } = await runCommand(
      agentsCommand,
      ['status', '--token', 'jwt'],
      gateway()
    );
    expect(requests[0]!.headers.Authorization).toBe('Bearer jwt');
    expect(code).toBe(0);
    expect(out).toMatch(/disabled +sub-agents/);
    expect(out).toMatch(/enabled +a2a/);
    expect(out).toMatch(/disabled +swarms/);
    // The server does not say it: "disabled" would be a guess.
    expect(out).not.toContain('binary-agents');
    const json = await runCommand(agentsCommand, ['status', '--json'], gateway());
    expect(JSON.parse(json.out)).toEqual({ 'sub-agents': false, a2a: true, swarms: false });
  });

  it.each([
    ['enable', 'sub-agents', { allowSubAgents: true }],
    ['disable', 'a2a', { allowA2A: false }],
    ['enable', 'swarms', { allowSwarms: true }],
  ] as const)('%ss %s', async (verb, feature, change) => {
    const { code, out, requests } = await runCommand(agentsCommand, [verb, feature], gateway());
    expect(requests).toEqual([
      expect.objectContaining({ method: 'PATCH', path: '/api/v1/security/policy', body: change }),
    ]);
    expect(code).toBe(0);
    expect(out).toBe(`  ${feature} ${verb}d\n`);
    const json = await runCommand(agentsCommand, [verb, feature, '--json'], gateway());
    expect(JSON.parse(json.out)).toEqual({ feature, enabled: verb === 'enable' });
  });

  it.each([['enable'], ['enable', 'nope'], ['disable', 'binary-agents'], ['nope']])(
    'refuses %s %s without a request',
    async (...argv) => {
      const { code, err, requests } = await runCommand(agentsCommand, argv, gateway());
      expect(code).toBe(1);
      expect(err).toContain('Usage: secureyeoman agents');
      expect(requests).toEqual([]);
    }
  );

  it('shows why the server refuses', async () => {
    for (const argv of [['status'], ['enable', 'a2a']]) {
      const { code, err } = await runCommand(agentsCommand, argv, () =>
        gatewayError(401, 'Unauthorized', 'Missing authentication credentials')
      );
      expect(code).toBe(1);
      expect(err).toContain('Missing authentication credentials (HTTP 401). Pass --token');
    }
  });
});
