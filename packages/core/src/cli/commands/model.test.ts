import Fastify from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { registerModelRoutes } from '../../ai/model-routes.js';
import type { SecureYeoman } from '../../secureyeoman.js';
import type { SoulManager } from '../../soul/manager.js';
import { registerSoulRoutes } from '../../soul/soul-routes.js';
import { gatewayError, runCommand, servedBy, type Answer } from '../__tests__/run-command.js';
import { modelCommand } from './model.js';

const { ollama } = vi.hoisted(() => ({
  ollama: {
    pull: vi.fn(),
    deleteModel: vi.fn(),
  },
}));
vi.mock('../../ai/providers/ollama.js', () => ({ OllamaProvider: ollama }));
vi.mock('../../ai/cost-calculator.js', () => ({
  getAvailableModelsAsync: async () => ({
    anthropic: [
      { provider: 'anthropic', model: 'claude-sonnet-4-6', inputPer1M: 3, outputPer1M: 15 },
    ],
    ollama: [{ provider: 'ollama', model: 'llama3', inputPer1M: 0, outputPer1M: 0 }],
  }),
}));

const fallback = { provider: 'openai', model: 'gpt-4o' };
const personalities = [
  { id: 'pers-1', name: 'FRIDAY', modelFallbacks: [fallback] },
  { id: 'pers-2', name: 'EDITH', modelFallbacks: [] },
];
const gateway = {
  getConfig: vi.fn(() => ({
    model: { provider: 'ollama', model: 'llama3', maxTokens: 8192, temperature: 0.7 },
  })),
  switchModel: vi.fn(),
  getModelDefault: vi.fn((): { provider: string; model: string } | null => null),
  setModelDefault: vi.fn(async () => undefined),
  clearModelDefault: vi.fn(async () => undefined),
};
const soul = {
  getActivePersonality: vi.fn(async (): Promise<unknown> => personalities[0]),
  listPersonalities: vi.fn(async () => ({ personalities, total: 2 })),
  updatePersonality: vi.fn(async (id: string, data: object) => ({ id, ...data })),
};

let server: Answer;
beforeEach(async () => {
  vi.clearAllMocks();
  const app = Fastify();
  registerModelRoutes(app, { secureYeoman: gateway as unknown as SecureYeoman });
  registerSoulRoutes(app, { soulManager: soul as unknown as SoulManager });
  await app.ready();
  server = servedBy(app);
});

const model = (...argv: string[]) => runCommand(modelCommand, argv, server);

/** The stream of a pull, as sy-core or an interrupted gateway sends it. */
const stream = (...events: object[]) =>
  new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });

describe('model', () => {
  it.each([[], ['--help'], ['-h']])('shows help: %s', async (...argv) => {
    const { code, out } = await model(...argv);
    expect(code).toBe(0);
    expect(out).toContain('personality-fallbacks');
  });

  it.each([['bogus'], ['default'], ['personality-fallbacks', 'bogus']])(
    'refuses an unknown action: %s',
    async (...argv) => {
      const { code, err } = await model(...argv);
      expect(code).toBe(1);
      expect(err).toContain('Usage:');
    }
  );

  it.each([['switch', 'openai'], ['default', 'set', 'openai'], ['pull'], ['rm']])(
    'needs its arguments: %s',
    async (...argv) => {
      const { code, err, requests } = await model(...argv);
      expect(code).toBe(1);
      expect(err).toContain('Usage: secureyeoman model');
      expect(requests).toEqual([]);
    }
  );

  it('shows the current model', async () => {
    const { code, out } = await model('info');
    expect(code).toBe(0);
    expect(out).toContain('Provider:     ollama');
    expect(out).toContain('Model:        llama3');
    expect(out).toContain('Max Tokens:   8192');
    expect(out).toContain('Temperature:  0.7');
    expect(JSON.parse((await model('info', '--json')).out)).toMatchObject({ provider: 'ollama' });
  });

  it('lists the models of the providers with their prices', async () => {
    const { code, out } = await model('list');
    expect(code).toBe(0);
    expect(out).toContain('anthropic:\n  claude-sonnet-4-6  ($3.0000/MTok in, $15.0000/MTok out)');
    expect(out).toContain('ollama:\n  llama3');

    const filtered = await model('list', '--provider', 'ollama');
    expect(filtered.out).toContain('llama3');
    expect(filtered.out).not.toContain('claude');
    expect(JSON.parse((await model('list', '--provider', 'ollama', '--json')).out)).toEqual({
      ollama: [{ provider: 'ollama', model: 'llama3', inputPer1M: 0, outputPer1M: 0 }],
    });
    expect((await model('list', '--provider', 'grok')).out).toContain('No models of grok');
  });

  it('lists a model without a known price, as sy-core sends it', async () => {
    const available = { grok: [{ model: 'grok-9', inputPer1M: null, outputPer1M: null }] };
    const { out } = await runCommand(modelCommand, ['list'], () => ({ available }));
    expect(out).toBe('\ngrok:\n  grok-9\n');
  });

  it('switches the model, and shows why the server refuses', async () => {
    const { code, out } = await model('switch', 'openai', 'gpt-4o');
    expect(gateway.switchModel).toHaveBeenCalledWith('openai', 'gpt-4o');
    expect(code).toBe(0);
    expect(out).toContain('Model switched to openai/gpt-4o');
    const refused = await model('switch', 'nope', 'x');
    expect(refused.code).toBe(1);
    expect(refused.err).toContain('Failed to switch model: Invalid provider. Must be one of');
  });

  it('gets, sets and clears the default', async () => {
    expect((await model('default', 'get')).out).toContain('No persistent model default');
    gateway.getModelDefault.mockReturnValueOnce(fallback);
    expect((await model('default', 'get')).out).toBe('Provider: openai\nModel:    gpt-4o\n');
    expect((await model('default', 'set', 'openai', 'gpt-4o')).out).toContain(
      'Model default set to openai/gpt-4o'
    );
    expect(gateway.setModelDefault).toHaveBeenCalledWith('openai', 'gpt-4o');
    expect((await model('default', 'clear')).out).toContain('Model default cleared');
    expect(gateway.clearModelDefault).toHaveBeenCalled();
    expect(JSON.parse((await model('default', 'clear', '--json')).out)).toEqual({ success: true });

    gateway.setModelDefault.mockRejectedValueOnce(new Error('Invalid provider: nope'));
    const refused = await model('default', 'set', 'nope', 'x');
    expect(refused.code).toBe(1);
    expect(refused.err).toBe('Failed to set model default: Invalid provider: nope (HTTP 400)\n');
  });

  it('shows the fallbacks of the active personality', async () => {
    const { code, out } = await model('personality-fallbacks', 'get');
    expect(code).toBe(0);
    expect(out).toBe('Model fallbacks for personality pers-1:\n  1. openai/gpt-4o\n');
    expect(JSON.parse((await model('personality-fallbacks', 'get', '--json')).out)).toEqual([
      fallback,
    ]);
    soul.getActivePersonality.mockResolvedValueOnce(null);
    const none = await model('personality-fallbacks', 'get');
    expect(none.code).toBe(1);
    expect(none.err).toContain('No personality is active');
  });

  it.each(['pers-2', 'edith'])('shows the fallbacks of personality %s', async (id) => {
    const { code, out } = await model('personality-fallbacks', 'get', '--personality-id', id);
    expect(code).toBe(0);
    expect(out).toContain('No model fallbacks configured');
  });

  it('says that a personality does not exist', async () => {
    const { code, err } = await model('personality-fallbacks', 'clear', '--personality-id', 'x');
    expect(code).toBe(1);
    expect(err).toBe('Personality not found: x\n');
    expect(soul.updatePersonality).not.toHaveBeenCalled();
  });

  it('sets the fallbacks of the active personality', async () => {
    const set = ['personality-fallbacks', 'set', 'openai/gpt-4o', 'openrouter/meta/llama-3'];
    const modelFallbacks = [fallback, { provider: 'openrouter', model: 'meta/llama-3' }];
    const { code, out } = await model(...set);
    expect(soul.updatePersonality).toHaveBeenCalledWith('pers-1', { modelFallbacks });
    expect(code).toBe(0);
    expect(out).toContain('  2. openrouter/meta/llama-3');
    expect(JSON.parse((await model(...set, '--json')).out)).toEqual(modelFallbacks);
  });

  it.each([
    [[], 'Usage:'],
    [['a/1', 'a/2', 'a/3', 'a/4', 'a/5', 'a/6'], 'maximum 5'],
    [['openai/gpt-4o', 'gpt-4o'], '"gpt-4o" is not <provider/model>'],
  ])('refuses to set %s', async (entries, reason) => {
    const { code, err, requests } = await model('personality-fallbacks', 'set', ...entries);
    expect(code).toBe(1);
    expect(err).toContain(reason);
    expect(requests).toEqual([]);
  });

  it('clears the fallbacks', async () => {
    const clear = ['personality-fallbacks', 'clear', '--personality-id', 'pers-2'];
    expect((await model(...clear)).out).toContain('cleared for personality pers-2');
    expect(soul.updatePersonality).toHaveBeenCalledWith('pers-2', { modelFallbacks: [] });
    expect(JSON.parse((await model(...clear, '--json')).out)).toEqual({ modelFallbacks: [] });

    soul.updatePersonality.mockRejectedValueOnce(new Error('Personality is locked'));
    const refused = await model(...clear);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain('Failed to clear model fallbacks: Personality is locked');
  });

  it('pulls a model and shows the progress', async () => {
    ollama.pull.mockImplementation(async function* () {
      yield { status: 'pulling manifest' };
      yield { status: 'downloading', total: 200, completed: 100 };
      yield { status: 'success' };
    });
    const { code, out, requests } = await model('pull', 'llama3', '--token', 'sck_key');
    expect(requests[0]).toMatchObject({
      method: 'POST',
      path: '/api/v1/model/ollama/pull',
      headers: { 'X-API-Key': 'sck_key' },
      body: { model: 'llama3' },
    });
    expect(code).toBe(0);
    expect(out).toContain('  pulling manifest\n');
    expect(out).toContain('[==========          ] 50% downloading');
    expect(out).toContain('✓ llama3 pulled successfully');

    const json = await model('pull', 'llama3', '--json');
    expect(JSON.parse(json.out)).toEqual({ success: true, model: 'llama3' });
    expect(json.err).toContain('downloading');
  });

  it('fails when Ollama fails', async () => {
    ollama.pull.mockImplementation(async function* () {
      yield { status: 'pulling manifest' };
      throw new Error('disk full');
    });
    const { code, out, err } = await model('pull', 'llama3');
    expect(code).toBe(1);
    expect(err).toContain('disk full');
    expect(out).not.toContain('pulled successfully');
  });

  it('fails when the stream ends early', async () => {
    const answer = () => stream({ status: 'downloading', total: 200, completed: 100 });
    const { code, err } = await runCommand(modelCommand, ['pull', 'llama3'], answer);
    expect(code).toBe(1);
    expect(err).toContain('ended before llama3 was pulled');
  });

  it('takes the last word of Ollama from sy-core, which adds none', async () => {
    const answer = () => stream({ status: 'verifying' }, { status: 'success' });
    expect((await runCommand(modelCommand, ['pull', 'llama3'], answer)).code).toBe(0);
  });

  it('fails when the server refuses the pull', async () => {
    gateway.getConfig.mockReturnValueOnce({
      model: { provider: 'openai', model: 'gpt-4o', maxTokens: 1, temperature: 0 },
    });
    const { code, out, err } = await model('pull', 'llama3');
    expect(code).toBe(1);
    expect(err).toContain('Pull is only available when Ollama is the configured provider');
    expect(out).not.toContain('pulled successfully');
  });

  it('removes a model', async () => {
    const { code, out } = await model('rm', 'library/llama3:8b');
    expect(ollama.deleteModel).toHaveBeenCalledWith('http://localhost:11434', 'library/llama3:8b');
    expect(code).toBe(0);
    expect(out).toContain('✓ library/llama3:8b removed');
    expect(JSON.parse((await model('rm', 'llama3', '--json')).out)).toEqual({
      success: true,
      model: 'llama3',
    });
    ollama.deleteModel.mockRejectedValueOnce(new Error('Model not found'));
    expect((await model('rm', 'x')).err).toBe(
      'Failed to remove model: Model not found (HTTP 404)\n'
    );
  });

  it('sends the token, and shows why the server refuses', async () => {
    expect((await model('info', '--token', 'jwt')).requests[0]!.headers.Authorization).toBe(
      'Bearer jwt'
    );
    for (const argv of [['info'], ['list'], ['default', 'get'], ['personality-fallbacks', 'get']]) {
      const { code, err } = await runCommand(modelCommand, argv, () =>
        gatewayError(401, 'Unauthorized', 'Missing token')
      );
      expect(code).toBe(1);
      expect(err).toContain('Missing token (HTTP 401). Pass --token or set SECUREYEOMAN_TOKEN.');
    }
  });

  it.each([['info'], ['pull', 'llama3']])('says why it cannot connect: %s', async (...argv) => {
    const { code, err } = await runCommand(modelCommand, argv, () => {
      throw new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND sy') });
    });
    expect(code).toBe(1);
    expect(err).toBe('Cannot reach http://127.0.0.1:18789: getaddrinfo ENOTFOUND sy\n');
  });
});
