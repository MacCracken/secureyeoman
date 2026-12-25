import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fastifyMultipart from '@fastify/multipart';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerDocumentRoutes, type DocumentRoutesOptions } from '../../brain/document-routes.js';
import { gatewayError, runCommand, servedBy, type Answer } from '../__tests__/run-command.js';
import { knowledgeCommand } from './knowledge.js';

const doc = {
  id: '019a1234-1234-7234-8234-1234567890ab',
  title: 'My Doc',
  format: 'pdf',
  status: 'ready',
  chunkCount: 12,
  errorMessage: null,
  createdAt: Date.UTC(2026, 2, 1),
};
const manager = {
  listDocuments: vi.fn(async () => [doc, { ...doc, id: 'broken', status: 'error' }]),
  getDocument: vi.fn(async (id: string) => (id === doc.id ? doc : null)),
  deleteDocument: vi.fn(async () => undefined),
  ingestUrl: vi.fn(async () => doc as Record<string, unknown>),
  ingestText: vi.fn(async () => doc),
  ingestBuffer: vi.fn(async () => doc),
  generateSourceGuide: vi.fn(async () => undefined),
};

let server: Answer;
let dir: string;
beforeEach(async () => {
  vi.clearAllMocks();
  dir = mkdtempSync(join(tmpdir(), 'cli-knowledge-'));
  const app = Fastify();
  await app.register(fastifyMultipart);
  app.addHook('onRequest', async (request) => {
    request.authUser = { userId: 'admin', role: 'admin' } as typeof request.authUser;
  });
  registerDocumentRoutes(app, {
    documentManager: manager,
    brainManager: {},
  } as unknown as DocumentRoutesOptions);
  await app.ready();
  server = servedBy(app);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

function file(name: string, content: string): string {
  const path = join(dir, name);
  writeFileSync(path, content);
  return path;
}

const knowledge = (...argv: string[]) => runCommand(knowledgeCommand, argv, server);

describe('knowledge', () => {
  it.each(['--help', '-h'])('shows help with %s', async (flag) => {
    const { code, out } = await knowledge(flag);
    expect(code).toBe(0);
    expect(out).toContain('ingest-url');
    // No server crawls beyond the page itself.
    expect(out).not.toContain('--depth');
  });

  it.each([[], ['unknown']])('refuses an unknown subcommand: %s', async (...argv) => {
    const { code, err } = await knowledge(...argv);
    expect(code).toBe(1);
    expect(err).toContain('Unknown subcommand');
  });

  it('lists the documents with the IDs that delete needs', async () => {
    const { code, out } = await knowledge('list');
    expect(code).toBe(0);
    expect(out).toContain('Ingested Documents (2)');
    expect(out).toContain(`${doc.id}  My Doc  pdf  12 chunks  2026-03-01 00:00:00`);
    expect(out).toMatch(/broken .* error/);
    manager.listDocuments.mockResolvedValueOnce([]);
    expect((await knowledge('list')).out).toContain('No ingested documents');
  });

  it('ingests a page', async () => {
    const { code, out } = await knowledge('ingest-url', 'https://example.com');
    expect(manager.ingestUrl).toHaveBeenCalledWith('https://example.com', null, 'private', 1);
    expect(code).toBe(0);
    expect(out).toContain('Ingested My Doc  (12 chunks)');
  });

  it('fails when the server could not ingest the page', async () => {
    const failed = { ...doc, status: 'error', chunkCount: 0, errorMessage: 'HTTP 404 Not Found' };
    manager.ingestUrl.mockResolvedValue(failed);
    const { code, out, err } = await knowledge('ingest-url', 'https://example.com');
    expect(code).toBe(1);
    expect(out).toBe('');
    expect(err).toBe('Ingest failed: HTTP 404 Not Found\n');
    const json = await knowledge('ingest-url', 'https://example.com', '--json');
    expect(json.code).toBe(1);
    expect(JSON.parse(json.out)).toEqual({ document: failed });
  });

  it('shows why the server refuses a page', async () => {
    const { code, err } = await knowledge('ingest-url', 'http://127.0.0.1/');
    expect(code).toBe(1);
    expect(err).toBe(
      'Ingest failed: URLs pointing to internal networks are not allowed (HTTP 400)\n'
    );
  });

  it('ingests a text file', async () => {
    expect((await knowledge('ingest-file', file('notes.md', '# Notes'))).code).toBe(0);
    expect(manager.ingestText).toHaveBeenCalledWith('# Notes', 'notes.md', null, 'private');
  });

  it.each(['report.pdf', 'page.HTML'])('uploads %s, which is no plain text', async (name) => {
    const { code, requests } = await knowledge(
      'ingest-file',
      file(name, '%PDF-1.7'),
      '--token',
      'jwt'
    );
    expect(code).toBe(0);
    expect(requests[0]).toMatchObject({
      method: 'POST',
      path: '/api/v1/brain/documents/upload',
      headers: { Authorization: 'Bearer jwt' },
    });
    expect(requests[0]!.headers).not.toHaveProperty('Content-Type');
    expect(manager.ingestBuffer).toHaveBeenCalledWith(
      Buffer.from('%PDF-1.7'),
      name,
      name.split('.')[1]!.toLowerCase(),
      null,
      'private',
      undefined
    );
  });

  it('says that an upload needs a license', async () => {
    const { code, err } = await runCommand(
      knowledgeCommand,
      ['ingest-file', file('report.pdf', 'x')],
      () => Response.json({ error: 'License required', feature: 'advanced_brain' }, { status: 402 })
    );
    expect(code).toBe(1);
    expect(err).toContain('requires an Enterprise license (feature: advanced_brain)');
  });

  it('reports a file that cannot be read', async () => {
    const { code, err } = await knowledge('ingest-file', join(dir, 'none.txt'));
    expect(code).toBe(1);
    expect(err).toContain('Failed to read file');
  });

  it('ingests text from stdin', async () => {
    const stdin = process.stdin;
    const input = {
      resume: () => undefined,
      async *[Symbol.asyncIterator]() {
        yield Buffer.from('Hello world');
      },
    };
    Object.defineProperty(process, 'stdin', { value: input, configurable: true });
    try {
      expect((await knowledge('ingest-text', '--title', 'My Note')).code).toBe(0);
    } finally {
      Object.defineProperty(process, 'stdin', { value: stdin, configurable: true });
    }
    expect(manager.ingestText).toHaveBeenCalledWith('Hello world', 'My Note', null, 'private');
  });

  it('deletes', async () => {
    expect((await knowledge('delete', doc.id)).out).toContain(`Deleted ${doc.id}`);
    expect(manager.deleteDocument).toHaveBeenCalledWith(doc.id);
    expect(JSON.parse((await knowledge('delete', doc.id, '--json')).out)).toEqual({
      deleted: true,
      id: doc.id,
    });
    const { code, err, requests } = await knowledge('delete', 'a/b');
    expect(requests[0]!.path).toBe('/api/v1/brain/documents/a%2Fb');
    expect(code).toBe(1);
    expect(err).toBe('Failed to delete: Document not found (HTTP 404)\n');
  });

  it.each(['ingest-url', 'ingest-file', 'delete'])('%s needs an argument', async (sub) => {
    const { code, err } = await knowledge(sub);
    expect(code).toBe(1);
    expect(err).toContain(`Usage: secureyeoman knowledge ${sub}`);
  });

  it('shows why the list is refused, and network errors', async () => {
    const { code, err } = await runCommand(knowledgeCommand, ['list'], () =>
      gatewayError(403, 'Forbidden', 'No access')
    );
    expect(code).toBe(1);
    expect(err).toBe('Failed to fetch documents: No access (HTTP 403)\n');
    const failed = await runCommand(knowledgeCommand, ['list'], () => {
      throw new Error('Network error');
    });
    expect(failed.code).toBe(1);
    expect(failed.err).toContain('Network error');
  });
});
