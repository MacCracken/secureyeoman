/**
 * Multimodal Command — Manage multimodal I/O operations.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { extname } from 'node:path';
import type {
  ImageGenResult,
  MultimodalJob,
  STTResult,
  TTSResult,
  VisionResult,
} from '@secureyeoman/shared';
import type { Command, CommandContext } from '../router.js';
import {
  extractBoolFlag,
  extractCommonFlags,
  extractFlag,
  formatCount,
  formatTable,
  formatTime,
  apiCall,
  apiErrorMessage,
  connectionError,
  LONG_TIMEOUT_MS,
  Spinner,
} from '../utils.js';

const IMAGE_TYPES = ['jpeg', 'png', 'gif', 'webp'];
const AUDIO_FORMATS = ['ogg', 'mp3', 'wav', 'webm', 'm4a', 'flac'];
/** File extensions and media subtypes that go by another name on the server. */
const SAME_TYPE: Record<string, string> = {
  jpg: 'jpeg',
  mpeg: 'mp3',
  mp4: 'm4a',
  'x-m4a': 'm4a',
  'x-wav': 'wav',
  'x-flac': 'flac',
};

/** The server takes the bytes of an image or a recording, not its address. */
async function readMedia(
  source: string,
  supported: string[]
): Promise<{ base64: string; type: string }> {
  let data: Buffer;
  let names: (string | undefined)[];
  if (/^https?:\/\//i.test(source)) {
    const response = await fetch(source, { signal: AbortSignal.timeout(LONG_TIMEOUT_MS) }).catch(
      (err: unknown) => {
        throw connectionError(source, err);
      }
    );
    if (!response.ok) throw new Error(`Cannot download ${source}: HTTP ${response.status}`);
    data = Buffer.from(await response.arrayBuffer());
    const subtype = response.headers.get('content-type')?.split(';')[0]?.split('/')[1];
    names = [extname(new URL(source).pathname).slice(1), subtype];
  } else {
    data = readFileSync(source);
    names = [extname(source).slice(1)];
  }
  const type = names
    .map((name) => name?.trim().toLowerCase() ?? '')
    .map((name) => SAME_TYPE[name] ?? name)
    .find((name) => supported.includes(name));
  if (!type) throw new Error(`Unsupported file type: ${source} (use ${supported.join(', ')})`);
  return { base64: data.toString('base64'), type };
}

export const multimodalCommand: Command = {
  name: 'multimodal',
  aliases: ['mm'],
  description: 'Manage multimodal I/O operations (vision, audio, image generation)',
  usage: 'secureyeoman multimodal <config|jobs|vision-analyze|speak|transcribe|generate>',

  async run(ctx: CommandContext): Promise<number> {
    let argv = ctx.argv;

    const helpResult = extractBoolFlag(argv, 'help', 'h');
    if (helpResult.value) {
      ctx.stdout.write(`
Usage: ${this.usage}

Commands:
  config                         Show multimodal configuration (TTS, STT, vision, imagegen)
  jobs [--limit N]               List multimodal job history

Operations (require running server):
  vision-analyze <file|url>      Describe an image (jpeg, png, gif, webp)
  speak <text> --output <file>   Generate speech from text (mp3)
  transcribe <file|url>          Transcribe audio to text (ogg, mp3, wav, webm, m4a, flac)
  generate <prompt>              Generate image from text prompt

Options:
  --limit <n>       Number of jobs to list (default: 20, at most 100)
  --output <file>   Where speak writes the audio
  --url <url>       Server URL (default: http://127.0.0.1:18789)
  --token <token>   Auth token (default: SECUREYEOMAN_TOKEN)
  --json            Output raw JSON
  -h, --help        Show this help
`);
      return 0;
    }
    argv = helpResult.rest;

    const { baseUrl, token, json, rest: argvAfterFlags } = extractCommonFlags(argv);
    argv = argvAfterFlags;
    const subcommand = argv[0];

    /** Posts to a provider behind the server; undefined after a failure. */
    const operate = async <T>(
      what: string,
      path: string,
      body: Record<string, unknown>
    ): Promise<T | undefined> => {
      const spinner = new Spinner(ctx.stderr);
      spinner.start(what);
      const result = await apiCall(baseUrl, `/api/v1/multimodal/${path}`, {
        method: 'POST',
        body,
        token,
        timeoutMs: LONG_TIMEOUT_MS,
      });
      if (!result.ok) {
        spinner.stop(`${what} failed: ${apiErrorMessage(result)}`, false);
        return undefined;
      }
      spinner.stop(`${what} done`, true);
      if (json) ctx.stdout.write(JSON.stringify(result.data, null, 2) + '\n');
      return result.data as T;
    };

    try {
      if (!subcommand || subcommand === 'config') {
        const result = await apiCall(baseUrl, '/api/v1/multimodal/config', { token });
        if (!result.ok) {
          ctx.stderr.write(`Failed to fetch config: ${apiErrorMessage(result)}\n`);
          return 1;
        }
        if (!json) ctx.stdout.write('\nMultimodal Configuration:\n');
        ctx.stdout.write(JSON.stringify(result.data, null, 2) + '\n');
      } else if (subcommand === 'jobs') {
        const limit = extractFlag(argv, 'limit').value;
        const query = limit ? `?limit=${encodeURIComponent(limit)}` : '';
        const result = await apiCall(baseUrl, `/api/v1/multimodal/jobs${query}`, { token });
        if (!result.ok) {
          ctx.stderr.write(`Failed to fetch jobs: ${apiErrorMessage(result)}\n`);
          return 1;
        }
        if (json) {
          ctx.stdout.write(JSON.stringify(result.data, null, 2) + '\n');
          return 0;
        }
        const { jobs, total } = result.data as {
          jobs: (MultimodalJob & { createdAt: string | number })[];
          total: number;
        };
        if (jobs.length === 0) {
          ctx.stdout.write('No multimodal jobs found.\n');
          return 0;
        }
        ctx.stdout.write(`\nMultimodal Jobs: ${formatCount(jobs.length, total)}\n`);
        ctx.stdout.write(
          formatTable(
            jobs.map((job) => ({
              id: job.id,
              type: job.type,
              status: job.status,
              created: formatTime(job.createdAt),
              error: job.error ?? '',
            }))
          ) + '\n'
        );
      } else if (subcommand === 'vision-analyze' && argv[1]) {
        const image = await readMedia(argv[1], IMAGE_TYPES);
        const result = await operate<VisionResult>('Analyzing image', 'vision/analyze', {
          imageBase64: image.base64,
          mimeType: `image/${image.type}`,
        });
        if (!result) return 1;
        if (!json) {
          ctx.stdout.write(`${result.description}\n`);
          if (result.labels.length > 0) ctx.stdout.write(`Labels: ${result.labels.join(', ')}\n`);
        }
      } else if (subcommand === 'speak' && argv[1]) {
        const outputResult = extractFlag(argv.slice(1), 'output', 'o');
        const text = outputResult.rest.join(' ');
        if (!text || !(outputResult.value || json)) {
          ctx.stderr.write('Usage: secureyeoman multimodal speak <text> --output <file.mp3>\n');
          return 1;
        }
        const result = await operate<TTSResult>('Generating speech', 'audio/speak', { text });
        if (!result) return 1;
        if (outputResult.value) {
          writeFileSync(outputResult.value, Buffer.from(result.audioBase64, 'base64'));
          if (!json) ctx.stdout.write(`Written to ${outputResult.value} (${result.format})\n`);
        }
      } else if (subcommand === 'transcribe' && argv[1]) {
        const audio = await readMedia(argv[1], AUDIO_FORMATS);
        const result = await operate<STTResult>('Transcribing audio', 'audio/transcribe', {
          audioBase64: audio.base64,
          format: audio.type,
        });
        if (!result) return 1;
        if (!json) ctx.stdout.write(`${result.text}\n`);
      } else if (subcommand === 'generate' && argv[1]) {
        const prompt = argv.slice(1).join(' ');
        const result = await operate<ImageGenResult>('Generating image', 'image/generate', {
          prompt,
        });
        if (!result) return 1;
        if (!json) {
          ctx.stdout.write(`${result.imageUrl}\n`);
          if (result.revisedPrompt) ctx.stdout.write(`Prompt used: ${result.revisedPrompt}\n`);
        }
      } else {
        ctx.stderr.write(`Unknown subcommand or missing argument: ${argv.join(' ')}\n`);
        ctx.stderr.write(`Run 'secureyeoman multimodal --help' for usage.\n`);
        return 1;
      }
      return 0;
    } catch (err) {
      ctx.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  },
};
