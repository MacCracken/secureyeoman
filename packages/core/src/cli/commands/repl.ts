/**
 * REPL Command — Interactive CLI for SecureYeoman.
 */

import * as readline from 'node:readline';
import * as path from 'node:path';
import * as os from 'node:os';
import { mkdirSync, existsSync, readFileSync, appendFileSync } from 'node:fs';
import type { Command, CommandContext } from '../router.js';
import {
  extractBoolFlag,
  extractCommonFlags,
  formatUptime,
  apiCall,
  apiErrorMessage,
  formatTable,
} from '../utils.js';
import { errorToString } from '../../utils/errors.js';

const REPL_COMMANDS = ['health', 'config', 'integration', 'help', 'exit', 'quit'];
const INTEGRATION_ACTIONS = ['list', 'show', 'delete', 'start', 'stop'];

const HELP_TEXT = `
Available commands:
  health                          Check server health
  config                          Show the AI model settings of the server
  integration list                List integrations
  integration show <id>           Show integration details
  integration start <id>          Start an integration
  integration stop <id>           Stop an integration
  integration delete <id>         Delete an integration
  help                            Show this help
  exit, quit                      Exit the REPL
`;

export const replCommand: Command = {
  name: 'repl',
  aliases: ['shell'],
  description: 'Interactive REPL',
  usage: 'secureyeoman repl [--url URL] [--token TOKEN]',

  async run(ctx: CommandContext): Promise<number> {
    let argv = ctx.argv;

    const helpResult = extractBoolFlag(argv, 'help', 'h');
    if (helpResult.value) {
      ctx.stdout.write(`
Usage: ${this.usage}

Options:
      --url <url>      Server URL (default: http://127.0.0.1:18789)
      --token <token>  Auth token (default: SECUREYEOMAN_TOKEN)
  -h, --help           Show this help
\n`);
      return 0;
    }
    argv = helpResult.rest;

    if (!process.stdin.isTTY) {
      ctx.stderr.write('Error: REPL requires an interactive terminal (TTY).\n');
      return 1;
    }

    const { baseUrl, token } = extractCommonFlags(argv);

    // History file
    const historyDir = path.join(os.homedir(), '.secureyeoman');
    const historyFile = path.join(historyDir, 'repl_history');
    if (!existsSync(historyDir)) {
      mkdirSync(historyDir, { recursive: true });
    }

    // Load history
    let history: string[] = [];
    if (existsSync(historyFile)) {
      try {
        history = readFileSync(historyFile, 'utf-8').split('\n').filter(Boolean).reverse();
      } catch {
        // Ignore history read errors
      }
    }

    const rl = readline.createInterface({
      input: process.stdin,
      output: ctx.stdout,
      prompt: 'secureyeoman> ',
      history,
      historySize: 500,
      completer: (line: string): [string[], string] => {
        const parts = line.trim().split(/\s+/);
        if (parts.length <= 1) {
          const hits = REPL_COMMANDS.filter((c) => c.startsWith(line.trim()));
          return [hits.length ? hits : REPL_COMMANDS, line];
        }
        if (parts[0] === 'integration' && parts.length === 2) {
          const hits = INTEGRATION_ACTIONS.filter((a) => a.startsWith(parts[1]!));
          return [hits.map((h) => `integration ${h}`), line];
        }
        return [[], line];
      },
    });

    ctx.stdout.write(`SecureYeoman REPL — connected to ${baseUrl}\n`);
    ctx.stdout.write('Type "help" for available commands, "exit" to quit.\n\n');
    rl.prompt();

    // One command after the other, also when several lines are pasted.
    let running = Promise.resolve();
    let closed = false;

    return new Promise<number>((resolve) => {
      rl.on('line', (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) {
          rl.prompt();
          return;
        }

        // Save to history
        try {
          appendFileSync(historyFile, trimmed + '\n');
        } catch {
          // Ignore history write errors
        }

        running = running
          .then(() => handleLine(trimmed, ctx, baseUrl, token))
          .then(() => {
            // A closed interface throws.
            if (!closed) rl.prompt();
          });
      });

      rl.on('close', () => {
        closed = true;
        void running.then(() => {
          ctx.stdout.write('\nGoodbye.\n');
          resolve(0);
        });
      });
    });
  },
};

async function handleLine(
  line: string,
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined
): Promise<void> {
  const parts = line.split(/\s+/);
  const cmd = parts[0];

  switch (cmd) {
    case 'exit':
    case 'quit':
      ctx.stdout.write('Goodbye.\n');
      process.exit(0);
      break;

    case 'help':
      ctx.stdout.write(HELP_TEXT);
      break;

    case 'health':
      await replHealth(ctx, baseUrl);
      break;

    case 'config':
      await replConfig(ctx, baseUrl, token);
      break;

    case 'integration':
      await replIntegration(ctx, baseUrl, token, parts.slice(1));
      break;

    default:
      ctx.stderr.write(`Unknown command: ${cmd}. Type "help" for available commands.\n`);
  }
}

async function replHealth(ctx: CommandContext, baseUrl: string): Promise<void> {
  try {
    const result = await apiCall(baseUrl, '/health');
    // The status comes with a 503 too, when a part of the server is down.
    const data = result.data as {
      status?: string;
      version: string;
      uptime: number;
      checks?: Record<string, unknown>;
    };
    if (!data.status) {
      ctx.stderr.write(`Health check failed: ${apiErrorMessage(result)}\n`);
      return;
    }
    ctx.stdout.write(
      `  Status: ${data.status}  Version: ${data.version}  Uptime: ${formatUptime(data.uptime)}\n`
    );
    for (const [name, ok] of Object.entries(data.checks ?? {})) {
      if (ok === false) ctx.stdout.write(`  Not working: ${name}\n`);
    }
  } catch (err) {
    ctx.stderr.write(`${errorToString(err)}\n`);
  }
}

async function replConfig(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined
): Promise<void> {
  try {
    const result = await apiCall(baseUrl, '/api/v1/model/info', { token });
    if (!result.ok) {
      ctx.stderr.write(`Config fetch failed: ${apiErrorMessage(result)}\n`);
      return;
    }
    const { current } = result.data as {
      current: {
        provider: string;
        model: string;
        maxTokens: number;
        temperature: number | null;
        localFirst: boolean;
      };
    };
    ctx.stdout.write(
      `  Model:       ${current.provider}/${current.model}\n` +
        `  Max tokens:  ${String(current.maxTokens)}\n` +
        `  Temperature: ${String(current.temperature ?? 'default')}\n` +
        `  Local first: ${current.localFirst ? 'on' : 'off'}\n`
    );
  } catch (err) {
    ctx.stderr.write(`${errorToString(err)}\n`);
  }
}

async function replIntegration(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  args: string[]
): Promise<void> {
  const action = args[0];
  if (!action) {
    ctx.stderr.write('Usage: integration <list|show|start|stop|delete> [id]\n');
    return;
  }

  try {
    switch (action) {
      case 'list': {
        const result = await apiCall(baseUrl, '/api/v1/integrations', { token });
        if (!result.ok) {
          ctx.stderr.write(`Failed: ${apiErrorMessage(result)}\n`);
          return;
        }
        const data = result.data as { integrations: Record<string, unknown>[] };
        if (data.integrations.length === 0) {
          ctx.stdout.write('No integrations.\n');
          return;
        }
        const rows = data.integrations.map((i) => ({
          id: String(i.id ?? ''),

          name: String(i.name ?? ''),

          platform: String(i.platform ?? ''),

          enabled: String(i.enabled ?? ''),
        }));
        ctx.stdout.write(formatTable(rows) + '\n');
        break;
      }

      case 'show': {
        const id = args[1];
        if (!id) {
          ctx.stderr.write('Usage: integration show <id>\n');
          return;
        }
        const result = await apiCall(baseUrl, `/api/v1/integrations/${encodeURIComponent(id)}`, {
          token,
        });
        if (!result.ok) {
          ctx.stderr.write(`Failed: ${apiErrorMessage(result)}\n`);
          return;
        }
        ctx.stdout.write(JSON.stringify(result.data, null, 2) + '\n');
        break;
      }

      case 'start':
      case 'stop': {
        const id = args[1];
        if (!id) {
          ctx.stderr.write(`Usage: integration ${action} <id>\n`);
          return;
        }
        const result = await apiCall(
          baseUrl,
          `/api/v1/integrations/${encodeURIComponent(id)}/${action}`,
          { method: 'POST', token }
        );
        if (!result.ok) {
          ctx.stderr.write(`Failed: ${apiErrorMessage(result)}\n`);
          return;
        }
        ctx.stdout.write(`Integration ${action === 'start' ? 'started' : 'stopped'}.\n`);
        break;
      }

      case 'delete': {
        const id = args[1];
        if (!id) {
          ctx.stderr.write('Usage: integration delete <id>\n');
          return;
        }
        const result = await apiCall(baseUrl, `/api/v1/integrations/${encodeURIComponent(id)}`, {
          method: 'DELETE',
          token,
        });
        if (!result.ok) {
          ctx.stderr.write(`Failed: ${apiErrorMessage(result)}\n`);
          return;
        }
        ctx.stdout.write('Integration deleted.\n');
        break;
      }

      default:
        ctx.stderr.write(`Unknown integration action: ${action}\n`);
    }
  } catch (err) {
    ctx.stderr.write(`${errorToString(err)}\n`);
  }
}
