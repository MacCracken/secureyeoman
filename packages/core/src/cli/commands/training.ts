/**
 * Training Command — Export conversations and memories as training datasets.
 */

import { createWriteStream } from 'node:fs';
import { resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Command, CommandContext } from '../router.js';
import {
  extractFlag,
  extractBoolFlag,
  extractCommonFlags,
  apiCall,
  apiErrorMessage,
  authHeaders,
  colorContext,
  handleLicenseError,
} from '../utils.js';

const USAGE = `
Usage: secureyeoman training [--url URL] [--token TOKEN] [--json] <action> [options]

Actions:
  export                        Export training dataset (streams to stdout or --out file)
  stats                         Show dataset counts (conversations, memories, knowledge)

Export options:
  --format <fmt>                Output format: sharegpt (default), instruction, raw
  --out <path>                  Write to file instead of stdout (a new file is readable by you only)
  --from <ms>                   Start timestamp (milliseconds since epoch)
  --to <ms>                     End timestamp (milliseconds since epoch)
  --personality-id <id>         Filter to one personality (repeatable)
  --limit <n>                   Max conversations to export (default 10000, at most 100000)

Options:
  --url <url>                   Server URL (default: http://127.0.0.1:18789)
  --token <token>               Auth token (default: SECUREYEOMAN_TOKEN)
  --json                        Output raw JSON (for stats action)
  -h, --help                    Show this help

Formats:
  sharegpt      ShareGPT JSONL — recommended for chat fine-tuning with LLaMA Factory,
                Unsloth, or axolotl. Each line: {"conversations":[{"from","value"},...]}
  instruction   Alpaca-style instruction JSONL. Each user/assistant pair becomes
                {"instruction":"...","output":"..."}. Good for SFT on instruction models.
  raw           Plain text corpus. Each conversation as labelled blocks. Use for
                unsupervised pre-training or SimCSE/contrastive embedding training.
`;

/** How the server ends an export that failed after its first line: status 200 is sent by then. */
const STREAM_ERROR = /(?:^|\n)\{"error":("(?:[^"\\]|\\.)*")\}\n$/;

export const trainingCommand: Command = {
  name: 'training',
  aliases: ['train'],
  description: 'Export conversations and memories as LLM training datasets',
  usage: 'secureyeoman training <export|stats> [options]',

  async run(ctx: CommandContext): Promise<number> {
    let argv = ctx.argv;
    const { green, bold, dim } = colorContext(ctx.stdout);

    const helpResult = extractBoolFlag(argv, 'help', 'h');
    if (helpResult.value || argv.length === 0) {
      ctx.stdout.write(USAGE + '\n');
      return 0;
    }
    argv = helpResult.rest;

    const { baseUrl, token, json: jsonOutput, rest: argvRest } = extractCommonFlags(argv);
    argv = argvRest;

    const formatResult = extractFlag(argv, 'format');
    argv = formatResult.rest;
    const outResult = extractFlag(argv, 'out');
    argv = outResult.rest;
    const fromResult = extractFlag(argv, 'from');
    argv = fromResult.rest;
    const toResult = extractFlag(argv, 'to');
    argv = toResult.rest;
    const limitResult = extractFlag(argv, 'limit');
    argv = limitResult.rest;

    // Collect all --personality-id values; extractFlag keeps only the last one
    const idFlag = '--personality-id';
    const personalityIds = argv
      .map((arg, i) => (arg === idFlag ? argv[i + 1] : arg.split(`${idFlag}=`, 2)[1]))
      .filter((id): id is string => !!id);
    argv = extractFlag(argv, 'personality-id').rest;

    const action = argv[0];

    try {
      switch (action) {
        case 'stats': {
          const result = await apiCall(baseUrl, '/api/v1/training/stats', { token });
          if (!result.ok) {
            if (handleLicenseError(result, ctx.stderr)) return 1;
            ctx.stderr.write(`Failed to get training stats: ${apiErrorMessage(result)}\n`);
            return 1;
          }
          const data = result.data as {
            conversations: number;
            memories: number;
            knowledge: number;
          };
          if (jsonOutput) {
            ctx.stdout.write(JSON.stringify(data) + '\n');
          } else {
            ctx.stdout.write(bold('Training dataset stats\n'));
            ctx.stdout.write(`  ${dim('Conversations:')} ${green(String(data.conversations))}\n`);
            ctx.stdout.write(`  ${dim('Memories:')}      ${green(String(data.memories))}\n`);
            ctx.stdout.write(`  ${dim('Knowledge:')}     ${green(String(data.knowledge))}\n`);
          }
          return 0;
        }

        case 'export': {
          const fmt = formatResult.value ?? 'sharegpt';
          if (!['sharegpt', 'instruction', 'raw'].includes(fmt)) {
            ctx.stderr.write(`Invalid format: ${fmt}. Must be sharegpt, instruction, or raw\n`);
            return 1;
          }

          const body: Record<string, unknown> = { format: fmt };
          for (const [name, { value }] of Object.entries({
            from: fromResult,
            to: toResult,
            limit: limitResult,
          })) {
            if (value === undefined) continue;
            if (!/^\d+$/.test(value)) {
              ctx.stderr.write(`Invalid --${name}: ${value}. Must be a whole number\n`);
              return 1;
            }
            body[name] = Number(value);
          }
          if (personalityIds.length) body.personalityIds = personalityIds;

          const outPath = outResult.value;

          if (!jsonOutput && outPath) {
            ctx.stderr.write(`Exporting ${fmt} to ${outPath}...\n`);
          }

          // No time limit for the whole export, which may be large; fetch itself gives up
          // when the server sends nothing for five minutes.
          const response = await fetch(`${baseUrl}/api/v1/training/export`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...authHeaders(token) },
            body: JSON.stringify(body),
          }).catch((err: unknown) => {
            const cause = (err as Error).cause as NodeJS.ErrnoException | undefined;
            const reason = cause?.message || cause?.code || (err as Error).message;
            throw new Error(`Cannot reach ${baseUrl}: ${reason}`, { cause: err });
          });

          if (!response.ok) {
            let data: unknown = await response.text();
            try {
              data = JSON.parse(data as string);
            } catch {
              // Not from the server itself, for example from a proxy: keep the text.
            }
            const result = { ok: false, status: response.status, data };
            if (handleLicenseError(result, ctx.stderr)) return 1;
            ctx.stderr.write(`Export failed: ${apiErrorMessage(result)}\n`);
            return 1;
          }

          if (!response.body) {
            ctx.stderr.write('No response body received\n');
            return 1;
          }

          let tail = '';
          const text = async function* (stream: NonNullable<typeof response.body>) {
            const decoder = new TextDecoder();
            for await (const chunk of stream) {
              const part = decoder.decode(chunk, { stream: true });
              tail = (tail + part).slice(-10_000);
              yield part;
            }
          };
          if (outPath) {
            // The dataset holds private conversations.
            await pipeline(
              text(response.body),
              createWriteStream(resolve(outPath), { mode: 0o600 })
            );
          } else {
            for await (const part of text(response.body)) ctx.stdout.write(part);
          }

          const streamError = STREAM_ERROR.exec(tail)?.[1];
          if (streamError) {
            ctx.stderr.write(
              `Export failed, the output is incomplete: ${JSON.parse(streamError) as string}\n`
            );
            return 1;
          }

          if (outPath) ctx.stderr.write('Export complete.\n');
          return 0;
        }

        default:
          ctx.stderr.write(`Unknown action: ${String(action)}\n${USAGE}\n`);
          return 1;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      ctx.stderr.write(`Error: ${msg}\n`);
      return 1;
    }
  },
};
