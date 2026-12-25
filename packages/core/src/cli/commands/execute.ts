/**
 * Execute Command — code execution on the server.
 */

import type { ExecutionResult, ExecutionSession } from '../../execution/types.js';
import type { Command, CommandContext } from '../router.js';
import {
  extractFlag,
  extractBoolFlag,
  extractCommonFlags,
  formatCount,
  formatTable,
  formatTime,
  apiCall,
  apiErrorMessage,
  LONG_TIMEOUT_MS,
} from '../utils.js';

export const executeCommand: Command = {
  name: 'execute',
  description: 'Run code on the server (not sandboxed)',
  usage: 'secureyeoman execute <subcommand> [options]',

  async run(ctx: CommandContext): Promise<number> {
    let argv = ctx.argv;

    const helpResult = extractBoolFlag(argv, 'help', 'h');
    if (helpResult.value || argv.length === 0) {
      ctx.stdout.write(`
Usage: ${this.usage}

Subcommands:
  run --runtime <rt> --code <code>   Execute code
  sessions                           List sessions
  history [--limit N]                Execution history
  approve <id>                       Approve pending execution
  reject <id>                        Reject pending execution

Options:
      --runtime <rt>   Runtime: node, python, shell
      --code <code>    Code to execute
      --session <id>   Reuse existing session
      --limit <N>      Limit results of sessions and history (default: 50, at most 100)
      --url <url>      Server URL (default: http://127.0.0.1:18789)
      --token <token>  Auth token (default: SECUREYEOMAN_TOKEN)
      --json           Output raw JSON
  -h, --help           Show this help
\n`);
      return 0;
    }
    argv = helpResult.rest;

    const subcommand = argv[0];
    argv = argv.slice(1);

    const { baseUrl, token, json: jsonOutput, rest: argvAfterFlags } = extractCommonFlags(argv);
    argv = argvAfterFlags;

    try {
      switch (subcommand) {
        case 'run': {
          const runtimeResult = extractFlag(argv, 'runtime');
          argv = runtimeResult.rest;
          const codeResult = extractFlag(argv, 'code');
          argv = codeResult.rest;
          const sessionResult = extractFlag(argv, 'session');

          if (!runtimeResult.value || !codeResult.value) {
            ctx.stderr.write('Usage: secureyeoman execute run --runtime <rt> --code <code>\n');
            return 1;
          }

          const body: Record<string, unknown> = {
            runtime: runtimeResult.value,
            code: codeResult.value,
          };
          if (sessionResult.value) body.sessionId = sessionResult.value;

          const res = await apiCall(baseUrl, '/api/v1/execution/run', {
            method: 'POST',
            body,
            token,
            timeoutMs: LONG_TIMEOUT_MS,
          });
          if (!res.ok) {
            ctx.stderr.write(`Execution failed: ${apiErrorMessage(res)}\n`);
            return 1;
          }
          const data = res.data as ExecutionResult | { error: string; approvalId: string };
          if (jsonOutput) {
            ctx.stdout.write(JSON.stringify(data, null, 2) + '\n');
          }
          // The server answers with 202 as well when it has not run the code.
          if ('approvalId' in data) {
            if (!jsonOutput) {
              ctx.stderr.write(
                `Not executed: ${data.error}\n` +
                  `Approve it with: secureyeoman execute approve ${data.approvalId}\n` +
                  'and then run the same command again.\n'
              );
            }
            return 1;
          }
          if (!jsonOutput) {
            if (data.stdout) ctx.stdout.write(data.stdout);
            if (data.stderr) ctx.stderr.write(data.stderr);
            ctx.stdout.write(`\nExit code: ${data.exitCode} (${data.duration}ms)\n`);
            ctx.stdout.write(`Session: ${data.sessionId}\n`);
          }
          return data.exitCode === 0 ? 0 : 1;
        }

        case 'sessions': {
          const limit = extractFlag(argv, 'limit').value ?? '50';
          const res = await apiCall(
            baseUrl,
            `/api/v1/execution/sessions?limit=${encodeURIComponent(limit)}`,
            { token }
          );
          if (!res.ok) {
            ctx.stderr.write(`Failed to fetch sessions: ${apiErrorMessage(res)}\n`);
            return 1;
          }
          const data = res.data as { sessions: ExecutionSession[]; total: number };
          if (jsonOutput) {
            ctx.stdout.write(JSON.stringify(data, null, 2) + '\n');
          } else {
            const rows = data.sessions.map((s) => ({
              id: s.id,
              runtime: s.runtime,
              status: s.status,
              created: formatTime(s.createdAt),
            }));
            ctx.stdout.write(`Sessions: ${formatCount(rows.length, data.total)}\n`);
            ctx.stdout.write(formatTable(rows) + '\n');
          }
          return 0;
        }

        case 'history': {
          const limit = extractFlag(argv, 'limit').value ?? '50';
          const res = await apiCall(
            baseUrl,
            `/api/v1/execution/history?limit=${encodeURIComponent(limit)}`,
            { token }
          );
          if (!res.ok) {
            ctx.stderr.write(`Failed to fetch history: ${apiErrorMessage(res)}\n`);
            return 1;
          }
          const data = res.data as { executions: ExecutionResult[]; total: number };
          if (jsonOutput) {
            ctx.stdout.write(JSON.stringify(data, null, 2) + '\n');
          } else {
            const rows = data.executions.map((e) => ({
              id: e.id,
              session: e.sessionId,
              exit: String(e.exitCode),
              duration: `${e.duration}ms`,
            }));
            ctx.stdout.write(`Executions: ${formatCount(rows.length, data.total)}\n`);
            ctx.stdout.write(formatTable(rows) + '\n');
          }
          return 0;
        }

        case 'approve':
        case 'reject': {
          const id = argv[0];
          if (!id) {
            ctx.stderr.write(`Usage: secureyeoman execute ${subcommand} <id>\n`);
            return 1;
          }
          const approve = subcommand === 'approve';
          const res = await apiCall(
            baseUrl,
            `/api/v1/execution/approve/${encodeURIComponent(id)}`,
            { method: approve ? 'POST' : 'DELETE', token }
          );
          if (!res.ok) {
            const what = approve ? 'Approval' : 'Rejection';
            ctx.stderr.write(`${what} failed: ${apiErrorMessage(res)}\n`);
            return 1;
          }
          if (jsonOutput) {
            // The gateway answers a rejection with 204 and no body.
            ctx.stdout.write(
              JSON.stringify(res.data || { id, status: 'rejected' }, null, 2) + '\n'
            );
          } else {
            ctx.stdout.write(`Execution ${id} ${approve ? 'approved' : 'rejected'}\n`);
          }
          return 0;
        }

        default:
          ctx.stderr.write(`Unknown subcommand: ${subcommand}\n`);
          return 1;
      }
    } catch (err) {
      ctx.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  },
};
