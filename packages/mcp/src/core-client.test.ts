import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CoreApiClient } from './core-client.js';

/** Runs the client against a real HTTP server, so that URLs are parsed as on the wire. */
describe('CoreApiClient', () => {
  let server: Server;
  let client: CoreApiClient;
  let requests: { method?: string; url?: string; contentType?: string }[];
  let answer: (req: IncomingMessage, res: ServerResponse) => void;

  beforeEach(async () => {
    requests = [];
    answer = (_req, res) => res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    server = createServer((req, res) => {
      requests.push({
        method: req.method,
        url: req.url,
        contentType: req.headers['content-type'],
      });
      answer(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    client = new CoreApiClient({ coreUrl: `http://127.0.0.1:${port}/`, apiKey: 'key' });
  });
  afterEach(() => new Promise((resolve) => server.close(resolve)));

  const refuseWith = (status: number, body: string) => {
    answer = (_req, res) => res.writeHead(status, { 'content-type': 'application/json' }).end(body);
  };

  it.each([
    ['204', 204],
    ['201 without a body', 201],
  ])('takes a %s as success', async (_name, status) => {
    answer = (_req, res) => res.writeHead(status).end();
    await expect(client.delete('/api/v1/github/ssh-keys/1')).resolves.toBeNull();
    await expect(client.put('/api/v1/integrations/jira/issues/A-1', {})).resolves.toBeNull();
  });

  it('returns a text answer as text', async () => {
    answer = (_req, res) => res.writeHead(200, { 'content-type': 'text/markdown' }).end('# Card');
    await expect(client.get('/api/v1/responsible-ai/model-cards/1/markdown')).resolves.toBe(
      '# Card'
    );
  });

  it('announces a JSON body only when it sends one', async () => {
    await client.post('/api/v1/audit/verify');
    await client.post('/api/v1/tasks', { name: 'x' });
    expect(requests.map((r) => r.contentType)).toEqual([undefined, 'application/json']);
  });

  it.each([
    '../../mcp/servers',
    '..',
    '.',
    '%2e%2e',
    '..\\..\\mcp',
    'x?limit=1',
    'x#y',
    'a b',
    '\t..',
  ])('sends nothing for the raw id %j', async (id) => {
    await expect(client.get(`/api/v1/brain/knowledge/${id}`)).rejects.toThrow('Not a valid path');
    expect(requests).toEqual([]);
  });

  it('sends encoded ids and the query as they are', async () => {
    const id = encodeURIComponent('../a?b#c d/é');
    await client.get(`/api/v1/brain/knowledge/${id}`, { q: 'x&y', empty: '' });
    expect(requests[0]?.url).toBe(`/api/v1/brain/knowledge/${id}?q=x%26y`);
  });

  it.each([
    [404, '{"error":"Not Found","statusCode":404}', ''],
    [404, '{"error":"Not Found","message":"Route GET:/x not found","statusCode":404}', ''],
    [405, '', ''],
    [
      501,
      '{"error":"Not implemented","message":"Speech needs a text-to-speech provider"}',
      ': Speech needs a text-to-speech provider',
    ],
  ])('says that core does not offer the function on %i %s', async (status, body, reason) => {
    refuseWith(status, body);
    await expect(client.post('/api/v1/x', {})).rejects.toThrow(
      `This core does not offer this function (POST /api/v1/x)${reason}`
    );
  });

  it('keeps "no such item" apart from "no such function"', async () => {
    refuseWith(404, '{"error":"Task not found"}');
    await expect(client.get('/api/v1/tasks/1')).rejects.toThrow(
      'Core API error 404: Task not found'
    );
  });

  it('names the permission that the key lacks', async () => {
    refuseWith(
      403,
      '{"error":"Insufficient permissions","statusCode":403,"resource":"tasks","action":"write","role":"service"}'
    );
    await expect(client.post('/api/v1/tasks', {})).rejects.toThrow(
      'Core API error 403: Insufficient permissions (tasks:write)'
    );
  });
});
