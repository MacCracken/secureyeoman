/**
 * Memory Command — Manage vector memory and brain operations.
 *
 * Supports `--local` flag for cold-start direct DB access without a running server.
 * Local mode is available for read-only subcommands: memories, knowledge, stats, activation.
 */

import type { MemoryAuditReport, MemoryHealthMetrics } from '@secureyeoman/shared';
import type { ConsolidationReport } from '../../brain/consolidation/types.js';
import type { CognitiveStats, KnowledgeEntry, Memory } from '../../brain/types.js';
import type { Command, CommandContext } from '../router.js';
import {
  extractFlag,
  extractBoolFlag,
  extractCommonFlags,
  formatTable,
  formatTime,
  apiCall,
  apiErrorMessage,
  LONG_TIMEOUT_MS,
  Spinner,
  unwrap,
} from '../utils.js';
import { errorToString } from '../../utils/errors.js';

const LOCAL_COMMANDS = ['stats', 'memories', 'knowledge', 'activation'];

/** The most entries that the server sends. */
const MAX_LIMIT = 200;

export const memoryCommand: Command = {
  name: 'memory',
  aliases: ['mem'],
  description: 'Manage vector memory and brain operations',
  usage:
    'secureyeoman memory <search|memories|knowledge|stats|consolidate|reindex|audit|schedule|activation>',

  async run(ctx: CommandContext): Promise<number> {
    let argv = ctx.argv;

    const helpResult = extractBoolFlag(argv, 'help', 'h');
    if (helpResult.value) {
      ctx.stdout.write(`
Usage: ${this.usage}

Commands:
  search <query>    Search memories by meaning and by words, best match first
  memories          List memories
  knowledge         List knowledge entries
  stats             Show brain/memory statistics
  consolidate       Trigger memory consolidation
  reindex           Rebuild vector index
  audit <action>    Memory audit (run|history|show <id>|approve <id>)
                      run: --scope <daily|weekly|monthly> (default: daily)
                           --personality-id <id>
  schedule <action> Audit schedule (show|set --scope <scope> --cron <expression>)
  activation        Show cognitive memory activation stats

Options:
  --url <url>       Server URL (default: http://127.0.0.1:18789)
  --token <token>   Auth token (default: SECUREYEOMAN_TOKEN)
  --local           Direct DB access (no running server needed, only for
                    ${LOCAL_COMMANDS.join(', ')})
  --limit <n>       Limit results (default: 10, at most ${String(MAX_LIMIT)})
  --json            Output raw JSON
  -h, --help        Show this help
`);
      return 0;
    }
    argv = helpResult.rest;

    const localResult = extractBoolFlag(argv, 'local');
    argv = localResult.rest;
    const isLocal = localResult.value;

    const { baseUrl, token, json, rest: argvAfterFlags } = extractCommonFlags(argv);
    argv = argvAfterFlags;
    const limitResult = extractFlag(argv, 'limit');
    argv = limitResult.rest;

    const limit = Number(limitResult.value ?? 10);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
      ctx.stderr.write(`--limit must be a number from 1 to ${String(MAX_LIMIT)}\n`);
      return 1;
    }
    const subcommand = argv[0];

    /** The answer of a request that has to succeed; `failure` says what did not work. */
    const request = async (
      failure: string,
      path: string,
      options: { method?: string; body?: unknown; timeoutMs?: number } = {}
    ): Promise<unknown> => {
      const result = await apiCall(baseUrl, path, { ...options, token });
      if (!result.ok) throw new Error(`${failure}: ${apiErrorMessage(result)}`);
      return result.data;
    };
    const printJson = (data: unknown): number => {
      ctx.stdout.write(JSON.stringify(data, null, 2) + '\n');
      return 0;
    };

    try {
      if (!subcommand) {
        ctx.stderr.write(`Run 'secureyeoman memory --help' for usage.\n`);
        return 1;
      }

      // ── Local (cold-start) mode for read-only subcommands ──────
      if (isLocal) {
        if (!LOCAL_COMMANDS.includes(subcommand)) {
          ctx.stderr.write(
            `--local mode only supports: ${LOCAL_COMMANDS.join(', ')}\n` +
              `Use without --local for: ${subcommand}\n`
          );
          return 1;
        }
        return await runLocalMemory(ctx, subcommand, json, limit);
      }

      if (subcommand === 'search') {
        const query = argv.slice(1).join(' ');
        if (!query) {
          ctx.stderr.write('Usage: secureyeoman memory search <query>\n');
          return 1;
        }
        // Not search/similar: that sends IDs and scores without the text.
        const data = await request(
          'Search failed',
          `/api/v1/brain/memories?${new URLSearchParams({ search: query, limit: String(limit) }).toString()}`
        );
        if (json) return printJson(data);
        const { memories } = data as { memories: Memory[] };
        if (memories.length === 0) {
          ctx.stdout.write('No similar memories found.\n');
          return 0;
        }
        ctx.stdout.write('\nSearch Results:\n');
        for (const m of memories) {
          ctx.stdout.write(`\n[${m.type}] ${m.id}\n`);
          ctx.stdout.write(`${shorten(m.content, 200)}\n`);
        }
      } else if (subcommand === 'memories') {
        const data = await request(
          'Failed to fetch memories',
          `/api/v1/brain/memories?limit=${String(limit)}`
        );
        if (json) return printJson(data);
        printMemories(ctx, (data as { memories: Memory[] }).memories, limit);
      } else if (subcommand === 'knowledge') {
        const data = await request(
          'Failed to fetch knowledge',
          `/api/v1/brain/knowledge?limit=${String(limit)}`
        );
        if (json) return printJson(data);
        printKnowledge(ctx, (data as { knowledge: KnowledgeEntry[] }).knowledge, limit);
      } else if (subcommand === 'stats') {
        const stats = unwrap<object>(
          await request('Failed to fetch stats', '/api/v1/brain/stats'),
          'stats'
        );
        if (json) return printJson(stats);
        printStats(ctx, 'Memory Statistics', stats);
        // The audit is not always available.
        const healthResult = await apiCall(baseUrl, '/api/v1/brain/audit/health', { token }).catch(
          () => undefined
        );
        if (healthResult?.ok) {
          const { health } = healthResult.data as { health: MemoryHealthMetrics };
          ctx.stdout.write('\nMemory Health:\n');
          ctx.stdout.write(`  Health Score: ${health.healthScore}/100\n`);
          ctx.stdout.write(`  Avg Importance: ${health.avgImportance}\n`);
          ctx.stdout.write(`  Expiring (7 days): ${health.expiringWithin7Days}\n`);
          ctx.stdout.write(
            `  Last Audit: ${health.lastAuditAt ? formatTime(health.lastAuditAt) : 'Never'}\n`
          );
        }
        ctx.stdout.write('\n');
      } else if (subcommand === 'consolidate') {
        const spinner = new Spinner(ctx.stderr);
        spinner.start('Running memory consolidation');
        const data = await request(
          'Memory consolidation failed',
          '/api/v1/brain/consolidation/run',
          { method: 'POST', timeoutMs: LONG_TIMEOUT_MS }
        );
        spinner.stop('Memory consolidation triggered successfully', true);
        if (json) return printJson(data);
        // sy-core sends no report.
        const report = unwrap<Partial<ConsolidationReport>>(data, 'report');
        if (report.summary) {
          const { merged, replaced, updated, keptSeparate, skipped } = report.summary;
          ctx.stdout.write(
            `Candidates: ${report.totalCandidates}  (merged ${merged}, replaced ${replaced}, ` +
              `updated ${updated}, kept separate ${keptSeparate}, skipped ${skipped})\n`
          );
        }
      } else if (subcommand === 'reindex') {
        const data = await request('Vector index rebuild failed', '/api/v1/brain/reindex', {
          method: 'POST',
          timeoutMs: LONG_TIMEOUT_MS,
        });
        if (json) return printJson(data);
        // What was indexed; sy-core says how much there is to do, or that there is nothing.
        const { message, memoriesCount, knowledgeCount } = data as {
          message: string;
          memoriesCount: number;
          knowledgeCount: number;
        };
        ctx.stdout.write(
          `${message}: ${memoriesCount} memories, ${knowledgeCount} knowledge entries\n`
        );
      } else if (subcommand === 'audit') {
        const action = argv[1];
        if (!action || action === 'run') {
          const scopeResult = extractFlag(argv.slice(1), 'scope');
          const scope = scopeResult.value ?? 'daily';
          const pidResult = extractFlag(scopeResult.rest, 'personality-id');
          const personalityId = pidResult.value;

          const spinner = new Spinner(ctx.stderr);
          spinner.start(`Running ${scope} memory audit`);
          const { report } = (await request('Memory audit failed', '/api/v1/brain/audit/run', {
            method: 'POST',
            body: { scope, personalityId },
            timeoutMs: LONG_TIMEOUT_MS,
          })) as { report: MemoryAuditReport };
          // An audit that breaks off is an answer too, with the reason in the report.
          const failed = report.status === 'failed';
          spinner.stop(`Memory audit ${report.status}`, !failed);
          if (json) {
            printJson({ report });
          } else {
            ctx.stdout.write(`Report ID: ${report.id}\n`);
            ctx.stdout.write(`Scope: ${report.scope}\n`);
            ctx.stdout.write(`Status: ${report.status}\n`);
            if (report.error) ctx.stdout.write(`Error: ${report.error}\n`);
          }
          return failed ? 1 : 0;
        } else if (action === 'history') {
          const { reports } = (await request(
            'Failed to fetch audit history',
            `/api/v1/brain/audit/reports?limit=${String(limit)}`
          )) as { reports: MemoryAuditReport[] };
          if (json) return printJson(reports);
          if (reports.length === 0) {
            ctx.stdout.write('No audit reports found.\n');
            return 0;
          }
          ctx.stdout.write(
            '\n' +
              formatTable(
                reports.map((r) => ({
                  // In full, because show and approve need it.
                  id: r.id,
                  scope: r.scope,
                  status: r.status,
                  started: formatTime(r.startedAt),
                }))
              ) +
              '\n'
          );
          noteLimit(ctx, reports.length, limit);
        } else if (action === 'show' && argv[2]) {
          const { report } = (await request(
            'Failed to fetch report',
            `/api/v1/brain/audit/reports/${encodeURIComponent(argv[2])}`
          )) as { report: MemoryAuditReport };
          return printJson(report);
        } else if (action === 'approve' && argv[2]) {
          const data = await request(
            'Failed to approve report',
            `/api/v1/brain/audit/reports/${encodeURIComponent(argv[2])}/approve`,
            { method: 'POST', body: {} }
          );
          if (json) return printJson(data);
          ctx.stdout.write('Report approved successfully.\n');
        } else {
          ctx.stderr.write(
            'Usage: secureyeoman memory audit <run|history|show <id>|approve <id>>\n'
          );
          return 1;
        }
      } else if (subcommand === 'schedule') {
        const action = argv[1];
        if (!action || action === 'show') {
          const { schedules } = (await request(
            'Failed to fetch schedule',
            '/api/v1/brain/audit/schedule'
          )) as { schedules: Record<string, string> };
          if (json) return printJson(schedules);
          ctx.stdout.write('\nAudit Schedules:\n');
          for (const [scope, cron] of Object.entries(schedules)) {
            ctx.stdout.write(`  ${scope}: ${cron}\n`);
          }
          ctx.stdout.write('\n');
        } else if (action === 'set') {
          const scopeResult = extractFlag(argv.slice(2), 'scope');
          const scope = scopeResult.value;
          const cronResult = extractFlag(scopeResult.rest, 'cron');
          const cron = cronResult.value;
          if (!scope || !cron) {
            ctx.stderr.write(
              'Usage: secureyeoman memory schedule set --scope <daily|weekly|monthly> --cron "0 2 * * *"\n'
            );
            return 1;
          }
          const data = await request('Failed to update schedule', '/api/v1/brain/audit/schedule', {
            method: 'PUT',
            body: { scope, schedule: cron },
          });
          if (json) return printJson(data);
          ctx.stdout.write(`Schedule for ${scope} updated to: ${cron}\n`);
        } else {
          ctx.stderr.write('Usage: secureyeoman memory schedule <show|set>\n');
          return 1;
        }
      } else if (subcommand === 'activation') {
        const stats = unwrap<CognitiveStats>(
          await request('Failed to fetch stats', '/api/v1/brain/cognitive-stats'),
          'stats'
        );
        if (json) return printJson(stats);
        printActivation(ctx, 'Cognitive Memory Activation', stats);
      } else {
        ctx.stderr.write(`Unknown subcommand: ${subcommand}\n`);
        ctx.stderr.write(`Run 'secureyeoman memory --help' for usage.\n`);
        return 1;
      }
      return 0;
    } catch (err) {
      ctx.stderr.write(`${errorToString(err)}\n`);
      return 1;
    }
  },
};

// ── Output ──────────────────────────────────────────────────────────

function shorten(text: string, length: number): string {
  return text.length > length ? `${text.substring(0, length)}...` : text;
}

/** The answers have no total, so a full page is the only sign that there may be more. */
function noteLimit(ctx: CommandContext, shown: number, limit: number): void {
  if (shown >= limit) {
    ctx.stdout.write(`\nOnly ${String(limit)} shown (--limit); there may be more.\n`);
  }
}

function printMemories(ctx: CommandContext, memories: Memory[], limit: number): void {
  if (memories.length === 0) {
    ctx.stdout.write('No memories found.\n');
    return;
  }
  const rows = memories.map((m) => ({
    id: m.id,
    type: m.type,
    importance: m.importance.toFixed(2),
    content: shorten(m.content, 40),
  }));
  ctx.stdout.write(`\n${formatTable(rows)}\n`);
  noteLimit(ctx, memories.length, limit);
}

function printKnowledge(ctx: CommandContext, knowledge: KnowledgeEntry[], limit: number): void {
  if (knowledge.length === 0) {
    ctx.stdout.write('No knowledge entries found.\n');
    return;
  }
  const rows = knowledge.map((k) => ({
    id: k.id,
    topic: k.topic.substring(0, 30),
    content: shorten(k.content, 40),
  }));
  ctx.stdout.write(`\n${formatTable(rows)}\n`);
  noteLimit(ctx, knowledge.length, limit);
}

function printStats(ctx: CommandContext, title: string, stats: object): void {
  ctx.stdout.write(`\n${title}:\n`);
  for (const [key, value] of Object.entries(stats)) {
    ctx.stdout.write(`  ${key}: ${JSON.stringify(value)}\n`);
  }
}

function printActivation(ctx: CommandContext, title: string, stats: CognitiveStats): void {
  // sy-core sends only a few totals.
  if (!Array.isArray(stats.topMemories)) {
    printStats(ctx, title, stats);
    return;
  }
  // PostgreSQL sends a number of the type numeric as text.
  const activations = (items: { id: string; activation: number | string }[]): string =>
    formatTable(items.map((i) => ({ ID: i.id, Activation: Number(i.activation).toFixed(3) })));

  ctx.stdout.write(`\n=== ${title} ===\n\n`);
  ctx.stdout.write(
    `Associations: ${stats.associationCount}  |  Avg Weight: ${stats.avgAssociationWeight.toFixed(3)}\n`
  );
  if (stats.topMemories.length > 0) {
    ctx.stdout.write(`\nTop Activated Memories:\n${activations(stats.topMemories)}\n`);
  }
  if (stats.topDocuments.length > 0) {
    ctx.stdout.write(`\nTop Activated Documents:\n${activations(stats.topDocuments)}\n`);
  }
  if (stats.accessTrend.length > 0) {
    const days = stats.accessTrend.map((t) => ({ Day: t.day, Accesses: String(t.count) }));
    ctx.stdout.write(`\n7-Day Access Trend:\n${formatTable(days)}\n`);
  }
}

// ── Local (cold-start) mode ─────────────────────────────────────────

async function runLocalMemory(
  ctx: CommandContext,
  subcommand: string,
  json: boolean,
  limit: number
): Promise<number> {
  const { liteBootstrap } = await import('../lite-bootstrap.js');
  const liteCtx = await liteBootstrap({ skipMigrations: true });

  try {
    const { BrainStorage } = await import('../../brain/storage.js');
    const brainStorage = new BrainStorage();
    const printJson = (data: unknown) => ctx.stdout.write(JSON.stringify(data, null, 2) + '\n');

    if (subcommand === 'stats') {
      const stats = await brainStorage.getStats();
      if (json) printJson(stats);
      else printStats(ctx, 'Memory Statistics (local)', stats);
    } else if (subcommand === 'memories') {
      const memories = await brainStorage.queryMemories({ limit });
      if (json) printJson(memories);
      else printMemories(ctx, memories, limit);
    } else if (subcommand === 'knowledge') {
      const knowledge = await brainStorage.queryKnowledge({ limit });
      if (json) printJson(knowledge);
      else printKnowledge(ctx, knowledge, limit);
    } else {
      const { CognitiveMemoryStorage } = await import('../../brain/cognitive-memory-store.js');
      const stats = await new CognitiveMemoryStorage().getCognitiveStats();
      if (json) printJson(stats);
      else printActivation(ctx, 'Cognitive Memory Activation (local)', stats);
    }
    return 0;
  } catch (err) {
    ctx.stderr.write(`Local mode error: ${errorToString(err)}\n`);
    return 1;
  } finally {
    await liteCtx.cleanup();
  }
}
