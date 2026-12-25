import { afterEach, describe, expect, it, vi } from 'vitest';
import type { McpServiceConfig } from '@secureyeoman/shared';
import { connect, fakeCore, passThrough } from '../test-support/fake-core.js';
import { registerConstitutionalTools } from './constitutional-tools.js';

describe('constitutional tools', () => {
  afterEach(() => vi.unstubAllGlobals());

  const tools = async (exposeConstitutional: boolean) => {
    const { client, requests } = fakeCore({
      'GET /api/v1/security/constitutional/principles': { principles: ['be kind'] },
      'POST /api/v1/security/constitutional/critique': { findings: [] },
      'POST /api/v1/security/constitutional/revise': { revised: 'better' },
    });
    const config = { exposeConstitutional } as McpServiceConfig;
    const mcp = await connect((server) => {
      registerConstitutionalTools(server, client, config, passThrough());
    });
    return { ...mcp, requests };
  };
  const text = { prompt: 'p', response: 'r' };

  it('reach the routes that core serves', async () => {
    const { call, requests } = await tools(true);
    expect((await call('constitutional_principles')).json()).toEqual({ principles: ['be kind'] });
    expect((await call('constitutional_critique', text)).json()).toEqual({ findings: [] });
    expect((await call('constitutional_revise', text)).json()).toEqual({ revised: 'better' });
    expect(requests.slice(1).map(({ body }) => body)).toEqual([text, text]);
  });

  it('refuse while the group is off, without asking core', async () => {
    const { call, requests } = await tools(false);
    const result = await call('constitutional_principles');
    expect(result.isError).toBe(true);
    expect(result.text).toContain('disabled');
    expect(requests).toEqual([]);
  });
});
