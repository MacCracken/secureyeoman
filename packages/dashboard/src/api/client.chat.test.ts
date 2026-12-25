// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  branchFromMessage,
  fetchAuditReports,
  fetchAuditSchedules,
  fetchGroupChatChannels,
  fetchGroupChatMessages,
  fetchKnowledge,
  fetchMarketHistorical,
  fetchMemories,
  fetchMemoryHealth,
  fetchOllamaPull,
  fetchReplayJob,
  ingestText,
  learnKnowledge,
  listDocuments,
  renameConversation,
  replayConversation,
  searchMemories,
  updateKnowledge,
  type OllamaPullProgress,
} from './client';

const mockFetch = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();

beforeEach(() => {
  mockFetch.mockReset().mockImplementation(() => Promise.resolve(Response.json({})));
  vi.stubGlobal('fetch', mockFetch);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('requests of the chat and the knowledge pages', () => {
  // The routes in crates/sy-core/src/routes: chat.rs, replay_jobs.rs, brain.rs, group_chat.rs
  it.each<[string, () => Promise<unknown>, string, string, unknown]>([
    [
      'rename',
      () => renameConversation('c1', 'Plans'),
      'PUT',
      '/conversations/c1',
      { title: 'Plans' },
    ],
    [
      'branch',
      () => branchFromMessage('c1', 4, { title: 'Other way' }),
      'POST',
      '/conversations/c1/branch',
      { messageIndex: 4, title: 'Other way' },
    ],
    [
      'replay',
      () => replayConversation('c1', { provider: 'openai', model: 'gpt-4o' }),
      'POST',
      '/conversations/c1/replay',
      { provider: 'openai', model: 'gpt-4o' },
    ],
    ['replay job', () => fetchReplayJob('j1'), 'GET', '/replay-jobs/j1', undefined],
    [
      'teach',
      () => learnKnowledge('tea', 'Green'),
      'POST',
      '/brain/knowledge',
      { topic: 'tea', content: 'Green' },
    ],
    [
      'edit knowledge',
      () => updateKnowledge('k1', { content: 'Black' }),
      'PUT',
      '/brain/knowledge/k1',
      { content: 'Black' },
    ],
    [
      'search memories',
      () => searchMemories({ query: 'dark mode', personalityId: 'p1', limit: 20 }),
      'GET',
      '/brain/search?q=dark+mode&personalityId=p1&limit=20',
      undefined,
    ],
    [
      'search knowledge',
      () => fetchKnowledge({ search: 'tea', limit: 20 }),
      'GET',
      '/brain/knowledge?q=tea&limit=20',
      undefined,
    ],
    [
      'memories',
      () => fetchMemories({ limit: 100 }),
      'GET',
      '/brain/memories?limit=100',
      undefined,
    ],
    [
      'documents of the organization',
      () => listDocuments({ visibility: 'shared' }),
      'GET',
      '/brain/documents?visibility=shared',
      undefined,
    ],
    [
      'text for the organization',
      () => ingestText('Be kind.', 'Policy', { visibility: 'shared' }),
      'POST',
      '/brain/documents/ingest-text',
      { text: 'Be kind.', title: 'Policy', visibility: 'shared' },
    ],
  ])('%s', async (_name, call, method, path, body) => {
    await call();
    const [url, init] = mockFetch.mock.calls[0];
    expect([init?.method ?? 'GET', url]).toEqual([method, `/api/v1${path}`]);
    expect(init?.body ? JSON.parse(init.body as string) : undefined).toEqual(body);
  });

  it.each<[string, () => Promise<unknown>]>([
    ['fetchMemories', () => fetchMemories()],
    ['fetchMemoryHealth', () => fetchMemoryHealth()],
    ['fetchAuditReports', () => fetchAuditReports()],
    ['fetchAuditSchedules', () => fetchAuditSchedules()],
    ['fetchGroupChatChannels', () => fetchGroupChatChannels()],
    ['fetchGroupChatMessages', () => fetchGroupChatMessages('i1', 'c1')],
  ])('%s rejects on failure, so that it does not read as nothing there', async (_name, call) => {
    mockFetch.mockResolvedValue(Response.json({ error: 'Not Found' }, { status: 404 }));
    await expect(call()).rejects.toThrow('Not Found');
  });

  it('reads the market history with and without the data field', async () => {
    const candles = { c: [1, 2], s: 'ok' };
    mockFetch
      .mockResolvedValueOnce(Response.json({ provider: 'finnhub', symbol: 'SPY', data: candles }))
      .mockResolvedValueOnce(Response.json(candles));
    expect((await fetchMarketHistorical('SPY')).data).toEqual(candles);
    expect((await fetchMarketHistorical('SPY')).data).toEqual(candles);
  });
});

describe('fetchOllamaPull', () => {
  const event = (progress: object) => `data: ${JSON.stringify(progress)}\n\n`;

  /** An answer whose chunks the test sends; without close() it stays open. */
  function openStream() {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const onCancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start: (c) => {
        controller = c;
      },
      cancel: onCancel,
    });
    mockFetch.mockImplementation((_url, init) => {
      init?.signal?.addEventListener('abort', () => {
        controller.error(init.signal!.reason);
      });
      return Promise.resolve(new Response(body));
    });
    return {
      send: (text: string) => {
        controller.enqueue(new TextEncoder().encode(text));
      },
      close: () => {
        controller.close();
      },
      onCancel,
    };
  }

  async function all() {
    const seen: OllamaPullProgress[] = [];
    for await (const progress of fetchOllamaPull('llama3')) seen.push(progress);
    return seen;
  }

  it('passes on every event, also a last one without a line end', async () => {
    const stream = openStream();
    const seen = all();
    stream.send(event({ status: 'downloading', completed: 1, total: 4 }).slice(0, 20));
    stream.send(event({ status: 'downloading', completed: 1, total: 4 }).slice(20));
    stream.send('data: {"error":"pull model manifest: file does not exist"}');
    stream.close();
    expect(await seen).toEqual([
      { status: 'downloading', completed: 1, total: 4 },
      { error: 'pull model manifest: file does not exist' },
    ]);
    expect(JSON.parse(mockFetch.mock.calls[0][1]!.body as string)).toEqual({ model: 'llama3' });
  });

  it('rejects with the message of the server when it refuses', async () => {
    mockFetch.mockResolvedValue(Response.json({ error: 'Ollama not reachable' }, { status: 502 }));
    await expect(all()).rejects.toThrow('Ollama not reachable');
  });

  it('waits as long as there is progress, and gives up when there is none', async () => {
    vi.useFakeTimers();
    const stream = openStream();
    const seen: OllamaPullProgress[] = [];
    const done = (async () => {
      for await (const progress of fetchOllamaPull('llama3')) seen.push(progress);
    })();
    const failed = expect(done).rejects.toThrow('stopped answering');
    // Ten minutes, longer than the fixed limit there was
    for (let i = 0; i < 12; i++) {
      await vi.advanceTimersByTimeAsync(50_000);
      stream.send(event({ status: 'downloading', completed: i }));
    }
    await vi.advanceTimersByTimeAsync(1_000);
    expect(seen).toHaveLength(12);
    await vi.advanceTimersByTimeAsync(60_000);
    await failed;
  });

  it('ends the request when the reader stops', async () => {
    const stream = openStream();
    stream.send(event({ status: 'downloading' }));
    for await (const progress of fetchOllamaPull('llama3')) {
      expect(progress.status).toBe('downloading');
      break;
    }
    expect(stream.onCancel).toHaveBeenCalled();
  });
});
