/**
 * Break-Glass CLI Command — Emergency access token retrieval.
 *
 * Usage:
 *   secureyeoman break-glass [--key <recovery-key>] [--url <url>]
 *   secureyeoman break-glass rotate [--token <admin-token>] [--url <url>]
 *
 * Reads the recovery key from the terminal, stdin or --key, posts it to
 * POST /api/v1/auth/break-glass, and prints the emergency JWT. "rotate" makes
 * a new recovery key with POST /api/v1/admin/break-glass/rotate.
 */

import type { Command, CommandContext } from '../router.js';
import {
  extractFlag,
  extractBoolFlag,
  extractCommonFlags,
  apiCall,
  apiErrorMessage,
  colorContext,
  readSecret,
} from '../utils.js';

function printHelp(stream: NodeJS.WritableStream): void {
  stream.write(`
Usage: secureyeoman break-glass [options]
       secureyeoman break-glass rotate [options]

Request an emergency break-glass access token, or make a new recovery key.

Options:
  --key <recovery-key>   Recovery key. Other users of this machine can read it in the
                         process list: better leave it out and enter it when asked, or
                         pipe it in
  --url <url>            SecureYeoman base URL (default: http://127.0.0.1:18789)
  --token <token>        Admin token for "rotate" (default: SECUREYEOMAN_TOKEN)
  --json                 Output raw JSON
  -h, --help             Show this help

The recovery key must have been generated beforehand, by an admin, via:
  secureyeoman break-glass rotate

The returned JWT grants 1-hour admin access and should be used only for
emergency recovery. Rotate the recovery key after use.
\n`);
}

/** Makes a new recovery key, which the server shows only this once. */
async function rotateKey(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  json: boolean
): Promise<number> {
  const result = await apiCall(baseUrl, '/api/v1/admin/break-glass/rotate', {
    method: 'POST',
    token,
  });
  if (!result.ok) {
    ctx.stderr.write(`Failed to rotate the recovery key: ${apiErrorMessage(result)}\n`);
    return 1;
  }
  if (json) {
    ctx.stdout.write(JSON.stringify(result.data, null, 2) + '\n');
    return 0;
  }
  const c = colorContext(ctx.stdout);
  const { recoveryKey } = result.data as { recoveryKey: string };
  ctx.stdout.write(`\n${c.yellow('  NEW RECOVERY KEY (shown only this once)')}\n\n`);
  ctx.stdout.write(`${recoveryKey}\n\n`);
  ctx.stdout.write('  Store it offline. The previous key no longer works.\n\n');
  return 0;
}

export const breakGlassCommand: Command = {
  name: 'break-glass',
  description: 'Request an emergency break-glass access token',
  usage: 'secureyeoman break-glass [rotate] [--key <recovery-key>] [--url <url>]',

  async run(ctx: CommandContext): Promise<number> {
    const c = colorContext(ctx.stdout);

    // --help
    const helpResult = extractBoolFlag(ctx.argv, 'help', 'h');
    if (helpResult.value) {
      printHelp(ctx.stdout);
      return 0;
    }

    const { baseUrl, token, json, rest: rest1 } = extractCommonFlags(helpResult.rest);
    const keyResult = extractFlag(rest1, 'key');

    const sub = keyResult.rest[0];
    if (sub === 'rotate') {
      try {
        return await rotateKey(ctx, baseUrl, token, json);
      } catch (err) {
        ctx.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
        return 1;
      }
    }
    if (sub !== undefined) {
      ctx.stderr.write(`Unknown argument: ${sub}\n`);
      printHelp(ctx.stderr);
      return 1;
    }

    const recoveryKey = keyResult.value || (await readSecret('Enter recovery key', ctx.stderr));
    if (!recoveryKey) {
      ctx.stderr.write('Recovery key is required: enter it when asked, or pipe it in.\n');
      return 1;
    }

    ctx.stderr.write('Activating break-glass session...\n');

    let result: { ok: boolean; status: number; data: unknown };
    try {
      result = await apiCall(baseUrl, '/api/v1/auth/break-glass', {
        method: 'POST',
        body: { recoveryKey },
      });
    } catch (err) {
      ctx.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }

    if (!result.ok) {
      // Not apiErrorMessage: after a wrong key it would ask for a token.
      const data = result.data as { message?: string; error?: string };
      const msg = data?.message ?? data?.error ?? `HTTP ${result.status}`;
      ctx.stderr.write(`Break-glass activation failed: ${msg}\n`);
      return 1;
    }
    if (json) {
      ctx.stdout.write(JSON.stringify(result.data, null, 2) + '\n');
      return 0;
    }

    const data = result.data as {
      token?: string;
      expiresAt?: number;
      sessionId?: string;
      message?: string;
    };

    ctx.stdout.write('\n');
    ctx.stdout.write(c.yellow('  EMERGENCY ACCESS TOKEN (valid 1 hour)\n'));
    ctx.stdout.write(c.bold('  ─────────────────────────────────────\n'));
    ctx.stdout.write(`  ${c.cyan('Session ID:')} ${data.sessionId ?? 'unknown'}\n`);
    if (data.expiresAt) {
      ctx.stdout.write(`  ${c.cyan('Expires At:')} ${new Date(data.expiresAt).toISOString()}\n`);
    }
    ctx.stdout.write('\n');
    ctx.stdout.write(`${data.token ?? ''}\n`);
    ctx.stdout.write('\n');
    ctx.stdout.write(
      c.yellow(
        '  WARNING: Rotate your recovery key after recovery completes.\n' +
          '  Run: secureyeoman break-glass rotate --token <admin-token>\n'
      )
    );
    ctx.stdout.write('\n');

    return 0;
  },
};
