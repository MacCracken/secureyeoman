import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MultimodalManager } from '../../multimodal/manager.js';
import { registerMultimodalRoutes } from '../../multimodal/multimodal-routes.js';
import { runCommand, servedBy, type Answer } from '../__tests__/run-command.js';
import { multimodalCommand } from './multimodal.js';

const job = {
  id: 'job-1',
  type: 'tts',
  status: 'failed',
  input: {},
  output: null,
  error: 'no key',
  durationMs: null,
  createdAt: new Date(Date.UTC(2026, 1, 3)),
};
const listJobs = vi.fn(async () => ({ jobs: [job], total: 40 }));
const manager = {
  getStorage: () => ({ listJobs }),
  getConfig: () => ({ enabled: true }),
  detectAvailableProviders: async () => ({ vision: { active: 'claude' } }),
  analyzeImage: vi.fn(async () => ({ description: 'A cat', labels: ['cat'], durationMs: 5 })),
  transcribeAudio: vi.fn(async () => ({ text: 'hello there', durationMs: 5 })),
  synthesizeSpeech: vi.fn(async () => ({
    audioBase64: Buffer.from('sound').toString('base64'),
    format: 'mp3',
    durationMs: 5,
  })),
  generateImage: vi.fn(async () => ({
    imageUrl: 'https://img.test/1.png',
    revisedPrompt: 'a red cat',
    durationMs: 5,
  })),
};

let server: Answer;
let dir: string;
beforeEach(async () => {
  vi.clearAllMocks();
  dir = mkdtempSync(join(tmpdir(), 'cli-multimodal-'));
  const app = Fastify();
  registerMultimodalRoutes(app, { multimodalManager: manager as unknown as MultimodalManager });
  await app.ready();
  server = servedBy(app);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function file(name: string, content: Buffer | string): string {
  const path = join(dir, name);
  writeFileSync(path, content);
  return path;
}

const multimodal = (...argv: string[]) => runCommand(multimodalCommand, argv, server);

describe('multimodal', () => {
  it.each(['--help', '-h'])('shows help with %s', async (flag) => {
    const { code, out } = await multimodal(flag);
    expect(code).toBe(0);
    expect(out).toContain('vision-analyze <file|url>');
  });

  it('shows the config', async () => {
    expect((await multimodal()).out).toContain('claude');
    expect(JSON.parse((await multimodal('config', '--json')).out)).toMatchObject({ enabled: true });
  });

  it('lists jobs', async () => {
    const { out } = await multimodal('jobs', '--limit', '1');
    expect(listJobs).toHaveBeenCalledWith(expect.objectContaining({ limit: 1 }));
    expect(out).toContain('Multimodal Jobs: 1 of 40');
    expect(out).toMatch(/job-1\s+tts\s+failed\s+2026-02-03 00:00:00\s+no key/);
    listJobs.mockResolvedValueOnce({ jobs: [], total: 0 });
    expect((await multimodal('jobs')).out).toContain('No multimodal jobs found');
  });

  it('sends the bytes of an image file', async () => {
    const { code, out } = await multimodal('vision-analyze', file('cat.JPG', 'pixels'));
    expect(manager.analyzeImage).toHaveBeenCalledWith({
      imageBase64: Buffer.from('pixels').toString('base64'),
      mimeType: 'image/jpeg',
    });
    expect(code).toBe(0);
    expect(out).toBe('A cat\nLabels: cat\n');
  });

  it('downloads an image and takes its type from the answer', async () => {
    const { code } = await runCommand(
      multimodalCommand,
      ['vision-analyze', 'https://img.test/cat'],
      (request) =>
        request.path === '/cat'
          ? new Response('pixels', { headers: { 'content-type': 'image/png; x=y' } })
          : server(request)
    );
    expect(code).toBe(0);
    expect(manager.analyzeImage).toHaveBeenCalledWith({
      imageBase64: Buffer.from('pixels').toString('base64'),
      mimeType: 'image/png',
    });
  });

  it('says why it cannot download an image', async () => {
    const { code, err } = await runCommand(
      multimodalCommand,
      ['vision-analyze', 'https://img.test/cat'],
      () => {
        throw new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND img.test') });
      }
    );
    expect(code).toBe(1);
    expect(err).toBe('Cannot reach https://img.test/cat: getaddrinfo ENOTFOUND img.test\n');
  });

  it('refuses a file that the server cannot take', async () => {
    const { code, err, requests } = await multimodal('vision-analyze', file('a.txt', 'x'));
    expect(code).toBe(1);
    expect(err).toContain('Unsupported file type');
    expect(requests).toEqual([]);
    expect((await multimodal('transcribe', join(dir, 'none.mp3'))).err).toContain('ENOENT');
  });

  it('sends a recording with its format', async () => {
    const recording = Buffer.alloc(2000, 1);
    const { code, out } = await multimodal('transcribe', file('memo.mp3', recording));
    expect(manager.transcribeAudio).toHaveBeenCalledWith({
      audioBase64: recording.toString('base64'),
      format: 'mp3',
    });
    expect(code).toBe(0);
    expect(out).toBe('hello there\n');
  });

  it('shows why a recording is refused', async () => {
    const { code, err } = await multimodal('transcribe', file('memo.ogg', 'short'));
    expect(code).toBe(1);
    expect(err).toContain('audio_too_short: audio data too small to be valid (HTTP 422)');
  });

  it('writes speech to a file', async () => {
    const path = join(dir, 'out.mp3');
    const { code, out } = await multimodal('speak', 'good', 'morning', '--output', path);
    expect(manager.synthesizeSpeech).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'good morning' })
    );
    expect(code).toBe(0);
    expect(readFileSync(path, 'utf-8')).toBe('sound');
    expect(out).toContain(`Written to ${path}`);
  });

  it('does not pay for speech that has nowhere to go', async () => {
    const { code, err, requests } = await multimodal('speak', 'good morning');
    expect(code).toBe(1);
    expect(err).toContain('--output');
    expect(requests).toEqual([]);
  });

  it('prints the address of a generated image', async () => {
    const { code, out } = await multimodal('generate', 'a', 'cat');
    expect(manager.generateImage).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: 'a cat' })
    );
    expect(code).toBe(0);
    expect(out).toContain('https://img.test/1.png');
    expect(out).toContain('a red cat');
  });

  it('prints nothing but JSON with --json, and sends the token', async () => {
    const image = file('cat.png', 'pixels');
    const recording = file('memo.mp3', Buffer.alloc(2000, 1));
    for (const argv of [
      ['jobs'],
      ['vision-analyze', image],
      ['transcribe', recording],
      ['speak', 'hi'],
      ['generate', 'a cat'],
    ]) {
      const { code, out, requests } = await multimodal(...argv, '--json', '--token', 'jwt');
      expect(code, argv[0]).toBe(0);
      expect(() => JSON.parse(out), argv[0]).not.toThrow();
      expect(requests[0]!.headers.Authorization, argv[0]).toBe('Bearer jwt');
    }
  });

  it('refuses an unknown subcommand and a missing argument', async () => {
    for (const argv of [['nope'], ['generate'], ['vision-analyze']]) {
      const { code, err } = await multimodal(...argv);
      expect(code).toBe(1);
      expect(err).toContain('Unknown subcommand or missing argument');
    }
  });
});
