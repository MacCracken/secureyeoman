/**
 * A2A Command — Agent-to-Agent protocol management.
 */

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

const TRUST_LEVELS = ['untrusted', 'verified', 'trusted'];

export const a2aCommand: Command = {
  name: 'a2a',
  description: 'Agent-to-Agent protocol management',
  usage: 'secureyeoman a2a <subcommand> [options]',

  async run(ctx: CommandContext): Promise<number> {
    let argv = ctx.argv;

    const helpResult = extractBoolFlag(argv, 'help', 'h');
    if (helpResult.value || argv.length === 0) {
      ctx.stdout.write(`
Usage: ${this.usage}

Subcommands:
  peers                              List known peers
  add --peer-url <url> [--name <n>]  Add a peer
  remove <id>                        Remove a peer
  trust <id> --level <level>         Set trust level (untrusted|verified|trusted)
  discover                           Trigger peer discovery
  delegate --peer <id> --task <desc> Delegate task to peer
  messages [--limit N]               Message history (default: 50, at most 100)

Options:
      --url <url>       Server URL (default: http://127.0.0.1:18789)
      --token <token>   Auth token (default: SECUREYEOMAN_TOKEN)
      --json            Output raw JSON
  -h, --help            Show this help
\n`);
      return 0;
    }
    argv = helpResult.rest;

    const { baseUrl, token, json: jsonOutput, rest } = extractCommonFlags(argv);
    const subcommand = rest[0];
    argv = rest.slice(1);

    /** Prints the answer as JSON with --json, otherwise `text`. */
    const done = (data: unknown, text: string): number => {
      ctx.stdout.write((jsonOutput ? JSON.stringify(data, null, 2) : text) + '\n');
      return 0;
    };

    try {
      switch (subcommand) {
        case 'peers': {
          const res = await apiCall(baseUrl, '/api/v1/a2a/peers?limit=100', { token });
          if (!res.ok) {
            ctx.stderr.write(`Failed to fetch peers: ${apiErrorMessage(res)}\n`);
            return 1;
          }
          const data = res.data as {
            peers: {
              id: string;
              name: string;
              url: string;
              trustLevel: string;
              status: string;
            }[];
            total: number;
          };
          const rows = data.peers.map((p) => ({
            id: p.id,
            name: p.name,
            url: p.url,
            trust: p.trustLevel,
            status: p.status,
          }));
          return done(data, `Total: ${formatCount(rows.length, data.total)}\n${formatTable(rows)}`);
        }

        case 'add': {
          const peerUrlResult = extractFlag(argv, 'peer-url');
          argv = peerUrlResult.rest;
          const nameResult = extractFlag(argv, 'name');

          if (!peerUrlResult.value) {
            ctx.stderr.write('Usage: secureyeoman a2a add --peer-url <url> [--name <n>]\n');
            return 1;
          }

          const body: Record<string, unknown> = { url: peerUrlResult.value };
          if (nameResult.value) body.name = nameResult.value;

          const res = await apiCall(baseUrl, '/api/v1/a2a/peers', {
            method: 'POST',
            token,
            body,
          });
          if (!res.ok) {
            ctx.stderr.write(`Failed to add peer: ${apiErrorMessage(res)}\n`);
            return 1;
          }
          const data = res.data as { peer: { id: string; name: string } };
          return done(data, `Peer added: ${data.peer.name} (${data.peer.id})`);
        }

        case 'remove': {
          const id = argv[0];
          if (!id) {
            ctx.stderr.write('Usage: secureyeoman a2a remove <id>\n');
            return 1;
          }
          const res = await apiCall(baseUrl, `/api/v1/a2a/peers/${encodeURIComponent(id)}`, {
            method: 'DELETE',
            token,
          });
          if (!res.ok) {
            ctx.stderr.write(`Failed to remove peer: ${apiErrorMessage(res)}\n`);
            return 1;
          }
          return done({ deleted: true }, `Peer ${id} removed`);
        }

        case 'trust': {
          const id = argv[0];
          argv = argv.slice(1);
          const levelResult = extractFlag(argv, 'level');

          // The gateway takes any other level without a complaint.
          if (!id || !levelResult.value || !TRUST_LEVELS.includes(levelResult.value)) {
            ctx.stderr.write(
              'Usage: secureyeoman a2a trust <id> --level <untrusted|verified|trusted>\n'
            );
            return 1;
          }

          const res = await apiCall(baseUrl, `/api/v1/a2a/peers/${encodeURIComponent(id)}/trust`, {
            method: 'PUT',
            token,
            body: { trustLevel: levelResult.value },
          });
          if (!res.ok) {
            ctx.stderr.write(`Failed to update trust: ${apiErrorMessage(res)}\n`);
            return 1;
          }
          const data = res.data as { peer: { trustLevel: string } };
          return done(data, `Peer ${id} trust level set to ${data.peer.trustLevel}`);
        }

        case 'discover': {
          const res = await apiCall(baseUrl, '/api/v1/a2a/discover', {
            method: 'POST',
            token,
            // The server asks one peer after the other and waits 5 s for each that is down.
            timeoutMs: LONG_TIMEOUT_MS,
          });
          if (!res.ok) {
            ctx.stderr.write(`Discovery failed: ${apiErrorMessage(res)}\n`);
            return 1;
          }
          const data = res.data as { discovered: unknown[] };
          return done(data, `Discovered ${data.discovered.length} peer(s)`);
        }

        case 'delegate': {
          const peerResult = extractFlag(argv, 'peer');
          argv = peerResult.rest;
          const taskResult = extractFlag(argv, 'task');

          if (!peerResult.value || !taskResult.value) {
            ctx.stderr.write('Usage: secureyeoman a2a delegate --peer <id> --task <desc>\n');
            return 1;
          }

          const res = await apiCall(baseUrl, '/api/v1/a2a/delegate', {
            method: 'POST',
            token,
            body: { peerId: peerResult.value, task: taskResult.value },
          });
          if (!res.ok) {
            ctx.stderr.write(`Delegation failed: ${apiErrorMessage(res)}\n`);
            return 1;
          }
          const data = res.data as { message: { id: string } };
          return done(data, `Task delegated (message: ${data.message.id})`);
        }

        case 'messages': {
          const limit = extractFlag(argv, 'limit').value ?? '50';
          const res = await apiCall(
            baseUrl,
            `/api/v1/a2a/messages?limit=${encodeURIComponent(limit)}`,
            { token }
          );
          if (!res.ok) {
            ctx.stderr.write(`Failed to fetch messages: ${apiErrorMessage(res)}\n`);
            return 1;
          }
          const data = res.data as {
            messages: {
              id: string;
              type: string;
              fromPeerId: string;
              toPeerId: string;
              timestamp: number;
            }[];
            total: number;
          };
          const rows = data.messages.map((m) => ({
            id: m.id,
            type: m.type,
            from: m.fromPeerId,
            to: m.toPeerId,
            time: formatTime(m.timestamp),
          }));
          return done(data, `Total: ${formatCount(rows.length, data.total)}\n${formatTable(rows)}`);
        }

        default:
          ctx.stderr.write(`Unknown subcommand: ${subcommand ?? '(none)'}\n`);
          return 1;
      }
    } catch (err) {
      ctx.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  },
};
