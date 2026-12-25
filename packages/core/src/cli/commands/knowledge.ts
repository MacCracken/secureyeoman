/**
 * CLI — knowledge command
 *
 * Subcommands: list, ingest-url, ingest-file, ingest-text, delete
 */

import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import type { KbDocument } from '../../brain/types.js';
import type { Command, CommandContext } from '../router.js';
import {
  extractBoolFlag,
  extractCommonFlags,
  extractFlag,
  apiCall,
  apiErrorMessage,
  colorContext,
  formatCount,
  formatTime,
  handleLicenseError,
  LONG_TIMEOUT_MS,
} from '../utils.js';

const USAGE = `
Usage: secureyeoman knowledge <subcommand> [options]

Subcommands:
  list                     List ingested documents
  ingest-url <url>         Ingest content from URL
  ingest-file <file>       Ingest a local file (MD, TXT; PDF and HTML need a license)
  ingest-text [--title T]  Ingest text from stdin
  delete <id>              Delete an ingested document

Options:
  --url <url>       Server URL (default: http://127.0.0.1:18789)
  --token <token>   Auth token (default: SECUREYEOMAN_TOKEN)
  --json            Output raw JSON
  --title <title>   Title for ingested text
  -h, --help        Show this help
`;

export const knowledgeCommand: Command = {
  name: 'knowledge',
  aliases: ['kb'],
  description: 'Knowledge base document ingestion and management',
  usage: 'secureyeoman knowledge <subcommand> [options]',

  async run(ctx: CommandContext): Promise<number> {
    let argv = ctx.argv;

    const helpResult = extractBoolFlag(argv, 'help', 'h');
    if (helpResult.value) {
      ctx.stdout.write(USAGE + '\n');
      return 0;
    }
    argv = helpResult.rest;

    const { baseUrl, token, json: jsonOutput, rest } = extractCommonFlags(argv);
    argv = rest;

    const sub = argv[0];
    const args = argv.slice(1);

    try {
      switch (sub) {
        case 'list':
          return await runList(ctx, baseUrl, token, jsonOutput);
        case 'ingest-url':
          return await runIngestUrl(ctx, baseUrl, token, jsonOutput, args);
        case 'ingest-file':
          return await runIngestFile(ctx, baseUrl, token, jsonOutput, args);
        case 'ingest-text':
          return await runIngestText(ctx, baseUrl, token, jsonOutput, args);
        case 'delete':
          return await runDelete(ctx, baseUrl, token, jsonOutput, args);
        default:
          ctx.stderr.write(`Unknown subcommand: ${sub ?? '(none)'}\n${USAGE}\n`);
          return 1;
      }
    } catch (err) {
      ctx.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  },
};

// ── list ──────────────────────────────────────────────────────────────────────

async function runList(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean
): Promise<number> {
  const res = await apiCall(baseUrl, '/api/v1/brain/documents', { token });
  if (!res.ok) {
    ctx.stderr.write(`Failed to fetch documents: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }
  const { documents, total } = res.data as { documents: KbDocument[]; total: number };
  if (documents.length === 0) {
    ctx.stdout.write('  No ingested documents.\n');
    return 0;
  }
  const c = colorContext(ctx.stdout);
  ctx.stdout.write(
    `\n  ${c.bold('Ingested Documents')} (${formatCount(documents.length, total)})\n\n`
  );
  for (const doc of documents) {
    const state = doc.status === 'ready' ? `${doc.chunkCount} chunks` : c.red(doc.status);
    ctx.stdout.write(
      `  ${c.cyan(doc.id)}  ${doc.title}  ${c.dim(doc.format ?? 'unknown')}  ${state}  ${c.dim(formatTime(doc.createdAt))}\n`
    );
  }
  ctx.stdout.write('\n');
  return 0;
}

// ── ingest ────────────────────────────────────────────────────────────────────

async function ingest(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean,
  route: string,
  body: unknown
): Promise<number> {
  const res = await apiCall(baseUrl, `/api/v1/brain/documents/${route}`, {
    method: 'POST',
    token,
    body,
    timeoutMs: LONG_TIMEOUT_MS,
  });
  if (handleLicenseError(res, ctx.stderr)) return 1;
  if (!res.ok) {
    ctx.stderr.write(`Ingest failed: ${apiErrorMessage(res)}\n`);
    return 1;
  }

  // A page that cannot be fetched or a file that cannot be parsed is a 201 too.
  const { document } = res.data as { document: KbDocument };
  const failed = document.status === 'error';
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
  } else if (failed) {
    ctx.stderr.write(`Ingest failed: ${document.errorMessage ?? 'unknown error'}\n`);
  } else {
    const c = colorContext(ctx.stdout);
    ctx.stdout.write(
      `  ${c.green('Ingested')} ${document.title}  (${document.chunkCount} chunks)\n`
    );
  }
  return failed ? 1 : 0;
}

async function runIngestUrl(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean,
  args: string[]
): Promise<number> {
  const url = args[0];
  if (!url) {
    ctx.stderr.write('Usage: secureyeoman knowledge ingest-url <url>\n');
    return 1;
  }
  return ingest(ctx, baseUrl, token, jsonOutput, 'ingest-url', { url });
}

async function runIngestFile(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean,
  args: string[]
): Promise<number> {
  const filePath = args[0];
  if (!filePath) {
    ctx.stderr.write('Usage: secureyeoman knowledge ingest-file <file>\n');
    return 1;
  }

  let content: Buffer;
  try {
    content = readFileSync(filePath);
  } catch {
    ctx.stderr.write(`Failed to read file: ${filePath}\n`);
    return 1;
  }

  const title = basename(filePath);
  // Only the upload route takes the text out of these formats.
  if (/\.(pdf|html?)$/i.test(title)) {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(content)]), title);
    return ingest(ctx, baseUrl, token, jsonOutput, 'upload', form);
  }
  return ingest(ctx, baseUrl, token, jsonOutput, 'ingest-text', {
    text: content.toString('utf-8'),
    title,
  });
}

async function runIngestText(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean,
  args: string[]
): Promise<number> {
  const title = extractFlag(args, 'title', 't').value ?? 'Untitled';

  const chunks: Buffer[] = [];
  const stdin = process.stdin;
  stdin.resume();
  for await (const chunk of stdin) {
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString('utf-8');
  return ingest(ctx, baseUrl, token, jsonOutput, 'ingest-text', { text, title });
}

// ── delete ────────────────────────────────────────────────────────────────────

async function runDelete(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean,
  args: string[]
): Promise<number> {
  const id = args[0];
  if (!id) {
    ctx.stderr.write('Usage: secureyeoman knowledge delete <id>\n');
    return 1;
  }

  const res = await apiCall(baseUrl, `/api/v1/brain/documents/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    token,
  });
  if (!res.ok) {
    ctx.stderr.write(`Failed to delete: ${apiErrorMessage(res)}\n`);
    return 1;
  }

  ctx.stdout.write(jsonOutput ? JSON.stringify({ deleted: true, id }) + '\n' : `  Deleted ${id}\n`);
  return 0;
}
