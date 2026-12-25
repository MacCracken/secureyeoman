import { afterEach, describe, expect, it, vi } from 'vitest';
import { connect, fakeCore, passThrough } from '../test-support/fake-core.js';
import { registerOllamaTools } from './ollama-tools.js';
import { globalToolRegistry } from './tool-utils.js';

const PULL = 'POST /api/v1/model/ollama/pull';

function stream(...events: object[]): Response {
  const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('');
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

function ollamaTools(routes: Parameters<typeof fakeCore>[0]) {
  const { client, requests } = fakeCore(routes);
  return connect((server) => registerOllamaTools(server, client, passThrough())).then((mcp) => ({
    ...mcp,
    requests,
  }));
}

describe('ollama-tools', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each([
    ['sy-core', [{ status: 'pulling manifest' }, { status: 'success' }]],
    ['the TypeScript gateway', [{ status: 'success' }, { status: 'done' }]],
  ])('ollama_pull reads the event stream of %s to its end', async (_core, events) => {
    const { call, requests } = await ollamaTools({ [PULL]: () => stream(...events) });
    const result = await call('ollama_pull', { model: 'llama3:8b' });
    expect(result.isError).toBe(false);
    expect(result.json()).toEqual({ success: true, model: 'llama3:8b' });
    expect(requests).toMatchObject([{ body: { model: 'llama3:8b' } }]);
  });

  it.each([
    [stream({ status: 'pulling manifest' }, { error: 'no space left' }), 'no space left'],
    [stream({ status: 'downloading' }), 'ended early (last status: downloading)'],
    [Response.json({ error: 'model:write is needed' }, { status: 403 }), 'model:write is needed'],
  ])('ollama_pull reports a failed download (%#)', async (answer, reason) => {
    const { call } = await ollamaTools({ [PULL]: () => answer });
    const result = await call('ollama_pull', { model: 'nope' });
    expect(result.isError).toBe(true);
    expect(result.text).toContain(reason);
  });

  it('answers before MCP clients give up, and tells the outcome on the next call', async () => {
    vi.useFakeTimers();
    let finish!: (answer: Response) => void;
    const finished = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    const { client } = fakeCore();
    const fetchMock = vi.fn(() => finished);
    vi.stubGlobal('fetch', fetchMock);
    await connect((server) => registerOllamaTools(server, client, passThrough()));
    const pull = () => globalToolRegistry.get('ollama_pull')!({ model: 'big' });
    const text = (result: Awaited<ReturnType<typeof pull>>) =>
      (result.content[0] as { text: string }).text;

    const first = pull();
    await vi.advanceTimersByTimeAsync(50_000);
    expect(JSON.parse(text(await first))).toMatchObject({ success: false, status: 'downloading' });

    const second = pull();
    finish(stream({ status: 'success' }));
    expect(JSON.parse(text(await second))).toEqual({ success: true, model: 'big' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('ollama_rm removes the model, tag and namespace included', async () => {
    const { call, requests } = await ollamaTools({
      'DELETE /api/v1/model/ollama/user%2Fllama3%3A8b': new Response(null, { status: 204 }),
    });
    const result = await call('ollama_rm', { model: 'user/llama3:8b' });
    expect(result.isError).toBe(false);
    expect(result.json()).toEqual({ success: true, model: 'user/llama3:8b' });
    expect(requests).toHaveLength(1);
  });

  it('ollama_rm reports a refusal', async () => {
    const { call } = await ollamaTools({
      'DELETE /api/v1/model/ollama/nope': Response.json(
        { error: 'Ollama error: model not found' },
        { status: 404 }
      ),
    });
    const result = await call('ollama_rm', { model: 'nope' });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('model not found');
  });
});
