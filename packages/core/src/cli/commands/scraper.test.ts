import Fastify from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { registerMcpRoutes, type McpRoutesOptions } from '../../mcp/mcp-routes.js';
import { gatewayError, runCommand, servedBy, type Answer } from '../__tests__/run-command.js';
import { scraperCommand } from './scraper.js';

const mcpServer = {
  id: 'mcp-1',
  name: 'filesystem',
  description: '',
  transport: 'stdio',
  args: [],
  env: {},
  enabled: false,
  createdAt: 0,
  updatedAt: 0,
};
const tool = (name: string) => ({
  name,
  description: `About ${name}`,
  inputSchema: {},
  serverId: 'ext',
  serverName: 'external',
});

const storage = {
  listServers: vi.fn(async () => ({ servers: [mcpServer], total: 120 })),
  getConfig: vi.fn(async () => ({
    exposeWeb: true,
    allowedUrls: ['https://a.test'],
    gitlabToken: 'glpat-1',
  })),
};
const client = { getAllTools: vi.fn(() => [tool('web_scrape_markdown'), tool('kb_search')]) };

let server: Answer;
beforeEach(async () => {
  vi.clearAllMocks();
  const app = Fastify();
  registerMcpRoutes(app, {
    mcpStorage: storage,
    mcpClient: client,
    mcpServer: {},
  } as unknown as McpRoutesOptions);
  await app.ready();
  server = servedBy(app);
});

const scraper = (...argv: string[]) => runCommand(scraperCommand, argv, server);

describe('scraper', () => {
  it('shows help', async () => {
    const { code, out } = await scraper('--help');
    expect(code).toBe(0);
    expect(out).toContain('--token');
  });

  it('shows the config', async () => {
    expect((await scraper()).out).toContain('"exposeWeb": true');
    expect((await scraper('config')).out).toContain('https://a.test');
  });

  it('prints no token of another tool, which the server sends too', async () => {
    const sent = JSON.stringify(await storage.getConfig());
    for (const flags of [[], ['--json']]) {
      const { out } = await scraper('config', ...flags);
      expect(sent).toContain('glpat-1');
      expect(out).not.toContain('glpat-1');
      expect(out).not.toContain('gitlabToken');
    }
  });

  it('lists the web tools by their real names', async () => {
    const { out } = await scraper('tools');
    expect(out).toContain('web_scrape_markdown');
    expect(out).toContain('About web_scrape_markdown');
    expect(out).not.toContain('kb_search');
  });

  it('says how to get web tools when there are none', async () => {
    client.getAllTools.mockReturnValueOnce([tool('kb_search')]);
    expect((await scraper('tools')).out).toContain('Enable MCP_EXPOSE_WEB=true');
  });

  it('lists the servers', async () => {
    const { out, requests } = await scraper('servers');
    expect(requests[0]!.query).toEqual({ limit: '100' });
    expect(out).toContain('MCP servers: 1 of 120');
    expect(out).toMatch(/mcp-1\s+filesystem\s+stdio\s+no/);
    storage.listServers.mockResolvedValueOnce({ servers: [], total: 0 });
    expect((await scraper('servers')).out).toContain('No MCP servers registered');
  });

  it.each(['config', 'tools', 'servers'])('prints JSON and sends the token: %s', async (sub) => {
    const { out, requests } = await scraper(sub, '--json', '--token', 'jwt');
    expect(() => JSON.parse(out)).not.toThrow();
    expect(requests[0]!.headers.Authorization).toBe('Bearer jwt');
  });

  it.each(['config', 'tools', 'servers'])('shows why the server refuses: %s', async (sub) => {
    const { code, err } = await runCommand(scraperCommand, [sub], () =>
      gatewayError(403, 'Forbidden', 'No access')
    );
    expect(code).toBe(1);
    expect(err).toBe(`Failed to fetch ${sub}: No access (HTTP 403)\n`);
  });

  it('refuses an unknown subcommand', async () => {
    const { code, err } = await scraper('nope');
    expect(code).toBe(1);
    expect(err).toContain('Unknown subcommand');
  });
});
