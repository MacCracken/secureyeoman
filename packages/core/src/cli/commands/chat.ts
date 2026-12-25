/**
 * Chat Command — Send a message to a personality and receive a response.
 *
 * Supports Unix-style piping: reads from stdin when not a TTY, writes clean
 * output to stdout when piped. Enables composable workflows:
 *   cat report.txt | secureyeoman chat -p friday
 *   secureyeoman chat -p friday "Analyze this" | secureyeoman chat -p t-ron "Summarize:" -
 */

import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { execSync } from 'node:child_process';
import { platform } from 'node:os';
import type { ReasoningStrategy } from '@secureyeoman/shared';
import type { Command, CommandContext } from '../router.js';
import {
  extractFlag,
  extractBoolFlag,
  extractCommonFlags,
  apiCall,
  apiErrorMessage,
  colorContext,
  findPersonality,
  handleLicenseError,
  LONG_TIMEOUT_MS,
  Spinner,
  isTerminal,
} from '../utils.js';

const USAGE = `
Usage: secureyeoman chat [options] [message]

Send a message to a personality and receive a response. Without a message the
piped input is sent; a "-" in the message stands for the piped input.

Options:
  -p, --personality <name|id>   Personality to chat with (default: active)
  --strategy <slug>             Reasoning strategy to apply
  --dry-run                     Preview the system prompt without sending
  -o, --output <path>           Write response to file
  -c, --copy                    Copy response to system clipboard
  --format <fmt>                Output format: markdown (default), json, plain
  --json                        Same as --format json
  --url <url>                   Server URL (default: http://127.0.0.1:18789)
  --token <token>               Auth token (default: SECUREYEOMAN_TOKEN)
  -h, --help                    Show this help

Examples:
  secureyeoman chat -p friday "What is STRIDE?"
  cat report.txt | secureyeoman chat -p friday
  cat report.txt | secureyeoman chat -p friday "Summarize:" -
  secureyeoman chat -p friday --dry-run "Test prompt"
  secureyeoman chat -p friday -o response.md "Analyze this threat"
  secureyeoman chat -p friday --format json "Hello"
`;

function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const onData = (chunk: Buffer) => chunks.push(chunk);
    const onEnd = () => {
      cleanup();
      resolve(Buffer.concat(chunks).toString('utf-8').trim());
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      process.stdin.removeListener('data', onData);
      process.stdin.removeListener('end', onEnd);
      process.stdin.removeListener('error', onError);
    };
    process.stdin.on('data', onData);
    process.stdin.on('end', onEnd);
    process.stdin.on('error', onError);
  });
}

function copyToClipboard(text: string): boolean {
  // xclip stays in the background, and would keep an output pipe open until the next copy.
  const run = (command: string): void => {
    execSync(command, { input: text, stdio: ['pipe', 'ignore', 'ignore'] });
  };
  try {
    const os = platform();
    if (os === 'darwin') {
      run('pbcopy');
    } else if (os === 'win32') {
      run('clip');
    } else {
      // Linux: try xclip first, fall back to xsel
      try {
        run('xclip -selection clipboard');
      } catch {
        run('xsel --clipboard --input');
      }
    }
    return true;
  } catch {
    return false;
  }
}

function stripMarkdown(text: string): string {
  return text
    .replace(/#{1,6}\s+/g, '') // headings
    .replace(/\*\*(.+?)\*\*/g, '$1') // bold
    .replace(/\*(.+?)\*/g, '$1') // italic
    .replace(/__(.+?)__/g, '$1') // bold alt
    .replace(/_(.+?)_/g, '$1') // italic alt
    .replace(/`{3}[\s\S]*?`{3}/g, (m) => m.replace(/`{3}\w*\n?/g, '')) // code blocks
    .replace(/`(.+?)`/g, '$1') // inline code
    .replace(/^\s*[-*+]\s+/gm, '  ') // list items
    .replace(/^\s*\d+\.\s+/gm, '  ') // ordered list items
    .replace(/\[(.+?)\]\(.+?\)/g, '$1') // links
    .replace(/^>\s+/gm, ''); // blockquotes
}

async function findStrategy(
  baseUrl: string,
  token: string | undefined,
  slug: string
): Promise<ReasoningStrategy> {
  const path = `/api/v1/soul/strategies/slug/${encodeURIComponent(slug)}`;
  const res = await apiCall(baseUrl, path, { token });
  if (!res.ok) throw new Error(`Strategy "${slug}": ${apiErrorMessage(res)}`);
  return res.data as ReasoningStrategy;
}

export const chatCommand: Command = {
  name: 'chat',
  description: 'Send a message to a personality',
  usage: 'secureyeoman chat [options] [message]',

  async run(ctx: CommandContext): Promise<number> {
    let argv = ctx.argv;
    const isTTY = isTerminal(ctx.stdout);
    const { green, dim, red, bold } = colorContext(ctx.stdout);

    // Help
    const helpResult = extractBoolFlag(argv, 'help', 'h');
    if (helpResult.value) {
      ctx.stdout.write(USAGE + '\n');
      return 0;
    }
    argv = helpResult.rest;

    // Common flags
    const { baseUrl, token, json, rest: argvRest } = extractCommonFlags(argv);
    argv = argvRest;

    // Chat-specific flags
    const personalityResult = extractFlag(argv, 'personality', 'p');
    argv = personalityResult.rest;

    const strategyResult = extractFlag(argv, 'strategy');
    argv = strategyResult.rest;

    const dryRunResult = extractBoolFlag(argv, 'dry-run');
    argv = dryRunResult.rest;

    const outputResult = extractFlag(argv, 'output', 'o');
    argv = outputResult.rest;

    const copyResult = extractBoolFlag(argv, 'copy', 'c');
    argv = copyResult.rest;

    const formatResult = extractFlag(argv, 'format');
    argv = formatResult.rest;

    const personality = personalityResult.value;
    const strategy = strategyResult.value;
    const dryRun = dryRunResult.value;
    const outputPath = outputResult.value;
    const copyToClip = copyResult.value;
    const format = json ? 'json' : (formatResult.value ?? 'markdown');

    if (!['markdown', 'json', 'plain'].includes(format)) {
      ctx.stderr.write(`Invalid format: ${format}. Must be markdown, json, or plain\n`);
      return 1;
    }

    // Collect message: remaining argv joined, or stdin if not a TTY
    if (argv.includes('-')) {
      const input = await readStdin();
      argv = argv.map((arg) => (arg === '-' ? input : arg));
    }
    let message = argv.join(' ').trim();

    if (!message && !process.stdin.isTTY) {
      message = await readStdin();
    }

    if (!message) {
      ctx.stderr.write('No message provided. Pass a message as an argument or pipe via stdin.\n');
      ctx.stderr.write(USAGE + '\n');
      return 1;
    }

    try {
      // The server ignores a name in place of an ID, and answers without a word about it.
      const personalityId = personality && (await findPersonality(baseUrl, token, personality)).id;
      const chosen = strategy ? await findStrategy(baseUrl, token, strategy) : undefined;

      // Dry run: show the composed prompt without sending
      if (dryRun) {
        const query = personalityId ? `?personalityId=${encodeURIComponent(personalityId)}` : '';
        const result = await apiCall(baseUrl, `/api/v1/soul/prompt/preview${query}`, { token });
        if (!result.ok) {
          ctx.stderr.write(`Failed to preview the prompt: ${apiErrorMessage(result)}\n`);
          return 1;
        }
        const { prompt, estimatedTokens } = result.data as {
          prompt: string;
          estimatedTokens: number;
        };
        if (format === 'json') {
          const preview = { prompt, estimatedTokens, strategy: chosen?.promptPrefix, message };
          ctx.stdout.write(JSON.stringify(preview, null, 2) + '\n');
          return 0;
        }
        ctx.stdout.write(`${bold('--- SYSTEM PROMPT ---')}\n${prompt}\n`);
        if (chosen) {
          ctx.stdout.write(`${bold(`--- STRATEGY: ${chosen.name} ---`)}\n${chosen.promptPrefix}\n`);
        }
        ctx.stdout.write(`${bold('--- MESSAGE ---')}\n${message}\n`);
        return 0;
      }

      // Send the chat request
      const spinner = new Spinner(ctx.stderr);
      if (isTTY) spinner.start('Thinking...');

      const startTime = Date.now();
      const result = await apiCall(baseUrl, '/api/v1/chat', {
        method: 'POST',
        body: { message, personalityId, strategyId: chosen?.id },
        token,
        timeoutMs: LONG_TIMEOUT_MS,
      });
      const elapsed = Date.now() - startTime;

      if (!result.ok) {
        if (isTTY) spinner.stop('Failed', false);
        if (handleLicenseError(result, ctx.stderr)) return 1;
        ctx.stderr.write(`Chat failed: ${apiErrorMessage(result)}\n`);
        return 1;
      }

      if (isTTY) spinner.stop('Done', true);

      const data = result.data as {
        content: string;
        conversationId?: string;
        model?: string;
        tokensUsed?: number;
      };

      const responseText = data.content;

      // Format output
      let output: string;
      switch (format) {
        case 'json':
          output = JSON.stringify(
            {
              response: responseText,
              conversationId: data.conversationId ?? null,
              model: data.model ?? null,
              personality: personality ?? null,
              strategy: strategy ?? null,
              tokensUsed: data.tokensUsed ?? null,
              elapsedMs: elapsed,
            },
            null,
            2
          );
          break;
        case 'plain':
          output = stripMarkdown(responseText);
          break;
        default: // markdown
          output = responseText;
      }

      if (!output.endsWith('\n')) output += '\n';

      // Write to stdout
      ctx.stdout.write(output);

      // Write to file if requested
      if (outputPath) {
        writeFileSync(resolve(outputPath), output, 'utf-8');
        if (isTTY) ctx.stderr.write(`${dim('Written to')} ${green(outputPath)}\n`);
      }

      // Copy to clipboard if requested
      if (copyToClip) {
        if (!copyToClipboard(output)) {
          ctx.stderr.write(`${red('Failed to copy to clipboard — install xclip or xsel')}\n`);
          return 1;
        }
        if (isTTY) ctx.stderr.write(`${dim('Copied to clipboard')}\n`);
      }

      // Show metadata on TTY
      if (isTTY && format !== 'json') {
        const parts: string[] = [];
        if (data.model) parts.push(`model: ${data.model}`);
        if (data.tokensUsed) parts.push(`tokens: ${data.tokensUsed}`);
        parts.push(`${elapsed}ms`);
        ctx.stderr.write(dim(`  [${parts.join(' | ')}]\n`));
      }

      return 0;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      ctx.stderr.write(`Error: ${msg}\n`);
      return 1;
    }
  },
};
