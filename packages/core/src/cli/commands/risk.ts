/**
 * Risk Command — Departmental Risk Register management
 *
 * Sub-commands:
 *   departments       List, create, show, or delete departments
 *   register          List, create, show, close, or delete register entries
 *   heatmap           Display cross-department risk heatmap
 *   summary           Executive risk summary
 *   report            Generate a department, executive or register report
 */

import type { Command, CommandContext } from '../router.js';
import {
  extractBoolFlag,
  extractCommonFlags,
  extractFlag,
  apiCall,
  apiErrorMessage,
  colorContext,
  formatCount,
} from '../utils.js';
import { errorToString } from '../../utils/errors.js';

const USAGE = `
Usage: secureyeoman risk <subcommand> [options]

Subcommands:
  departments [list]         List departments
  departments show <id>      Show department details
  departments create         Create department (--name, --description, --mission)
  departments delete <id>    Delete department (--force to ignore open entries)
  register [list]            List register entries (--department, --status, --category, --severity)
  register show <id>         Show register entry
  register create            Create entry (--department, --title, --category, --severity, --likelihood, --impact)
  register close <id>        Close a register entry
  register delete <id>       Delete a register entry
  heatmap                    Display risk heatmap
  summary                    Executive risk summary
  report <id|executive|register>  Generate reports (--format md|html|csv|json, --output <file>);
                             executive has no csv, register only csv and json

Options:
  --url <url>       Server URL (default: http://127.0.0.1:18789)
  --local           Direct DB access (no running server needed, read-only commands)
  --token <token>   Auth token (default: SECUREYEOMAN_TOKEN)
  --json            Output raw JSON
  -h, --help        Show this help
`;

const REPORT_FORMATS = ['md', 'html', 'csv', 'json'];

/** The action and its arguments; without an action (`risk register --status open`) it is "list". */
function splitAction(args: string[]): [string, string[]] {
  const [first, ...rest] = args;
  return first === undefined || first.startsWith('-') ? ['list', args] : [first, rest];
}

/** The filters of `risk register list`, named as the server names them. */
function registerFilters(args: string[]) {
  const department = extractFlag(args, 'department', 'd');
  const status = extractFlag(department.rest, 'status', 's');
  const category = extractFlag(status.rest, 'category', 'c');
  const severity = extractFlag(category.rest, 'severity');
  return {
    departmentId: department.value,
    status: status.value,
    category: category.value,
    severity: severity.value,
  };
}

export const riskCommand: Command = {
  name: 'risk',
  aliases: ['rsk'],
  description: 'Departmental risk register management',
  usage: 'secureyeoman risk <departments|register|heatmap|summary|report> [options]',

  async run(ctx: CommandContext): Promise<number> {
    let argv = ctx.argv;

    const helpResult = extractBoolFlag(argv, 'help', 'h');
    if (helpResult.value) {
      ctx.stdout.write(USAGE + '\n');
      return 0;
    }
    argv = helpResult.rest;

    const localResult = extractBoolFlag(argv, 'local');
    argv = localResult.rest;
    const isLocal = localResult.value;

    const { baseUrl, token, json: jsonOutput, rest } = extractCommonFlags(argv);
    argv = rest;

    const sub = argv[0];
    const args = argv.slice(1);

    try {
      // ── Local (cold-start) mode for read-only subcommands ──────
      if (isLocal) {
        const LOCAL_COMMANDS = ['summary', 'departments', 'register'];
        const name = sub === 'dept' ? 'departments' : sub === 'reg' ? 'register' : sub;
        if (!name || !LOCAL_COMMANDS.includes(name)) {
          ctx.stderr.write(`--local mode only supports: ${LOCAL_COMMANDS.join(', ')}\n`);
          return 1;
        }
        return await runLocalRisk(ctx, name, jsonOutput, args);
      }

      switch (sub) {
        case 'departments':
        case 'dept':
          return await runDepartments(ctx, baseUrl, token, jsonOutput, args);
        case 'register':
        case 'reg':
          return await runRegister(ctx, baseUrl, token, jsonOutput, args);
        case 'heatmap':
          return await runHeatmap(ctx, baseUrl, token, jsonOutput);
        case 'summary':
          return await runSummary(ctx, baseUrl, token, jsonOutput);
        case 'report':
          return await runReport(ctx, baseUrl, token, args);
        default:
          ctx.stderr.write(`Unknown subcommand: ${sub ?? '(none)'}\n${USAGE}\n`);
          return 1;
      }
    } catch (err) {
      ctx.stderr.write(`${errorToString(err)}\n`);
      return 1;
    }
  },
};

// ── Departments ────────────────────────────────────────────────

async function runDepartments(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean,
  args: string[]
): Promise<number> {
  const [action, actionArgs] = splitAction(args);

  if (action === 'list') {
    const res = await apiCall(baseUrl, '/api/v1/risk/departments?limit=100', { token });
    if (!res.ok) {
      ctx.stderr.write(`Failed to fetch departments: ${apiErrorMessage(res)}\n`);
      return 1;
    }
    if (jsonOutput) {
      ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
      return 0;
    }

    const c = colorContext(ctx.stdout);
    const { items = [], total } = res.data as any;
    if (items.length === 0) {
      ctx.stdout.write('  No departments found.\n');
      return 0;
    }
    ctx.stdout.write(`\n  ${c.bold('Departments')} (${formatCount(items.length, total)})\n\n`);
    for (const d of items) {
      ctx.stdout.write(
        `  ${c.cyan(d.id)}  ${d.name}${d.parentId ? c.dim(` (child of ${d.parentId})`) : ''}\n`
      );
    }
    ctx.stdout.write('\n');
    return 0;
  }

  if (action === 'show') {
    const id = actionArgs[0];
    if (!id) {
      ctx.stderr.write('Usage: secureyeoman risk departments show <id>\n');
      return 1;
    }
    const res = await apiCall(
      baseUrl,
      `/api/v1/risk/departments/${encodeURIComponent(id)}/scorecard`,
      { token }
    );
    if (!res.ok) {
      ctx.stderr.write(`Failed to fetch department: ${apiErrorMessage(res)}\n`);
      return 1;
    }
    if (jsonOutput) {
      ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
      return 0;
    }

    const sc = (res.data as any)?.scorecard;
    const c = colorContext(ctx.stdout);
    ctx.stdout.write(`\n  ${c.bold(sc.department.name)}\n`);
    if (sc.department.mission)
      ctx.stdout.write(`  ${c.dim('Mission:')} ${sc.department.mission}\n`);
    ctx.stdout.write(
      `  ${c.dim('Open risks:')} ${sc.openRisks}  ${c.dim('Overdue:')} ${sc.overdueRisks}  ${c.dim('Critical:')} ${sc.criticalRisks}\n`
    );
    if (sc.latestScore) {
      ctx.stdout.write(`  ${c.dim('Overall score:')} ${sc.latestScore.overallScore.toFixed(1)}\n`);
    }
    if (sc.appetiteBreaches.length > 0) {
      ctx.stdout.write(`  ${c.red(`${sc.appetiteBreaches.length} appetite breach(es)`)}\n`);
    }
    ctx.stdout.write('\n');
    return 0;
  }

  if (action === 'create') {
    let rest = actionArgs;
    const nameFlag = extractFlag(rest, 'name', 'n');
    rest = nameFlag.rest;
    const descFlag = extractFlag(rest, 'description', 'd');
    rest = descFlag.rest;
    const missionFlag = extractFlag(rest, 'mission', 'm');

    if (!nameFlag.value) {
      ctx.stderr.write('--name is required\n');
      return 1;
    }

    const res = await apiCall(baseUrl, '/api/v1/risk/departments', {
      method: 'POST',
      token,
      body: {
        name: nameFlag.value,
        description: descFlag.value,
        mission: missionFlag.value,
      },
    });
    if (!res.ok) {
      ctx.stderr.write(`Failed to create department: ${apiErrorMessage(res)}\n`);
      return 1;
    }
    if (jsonOutput) {
      ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
      return 0;
    }
    const dept = (res.data as any)?.department;
    ctx.stdout.write(`  Created department ${dept.id} — ${dept.name}\n`);
    return 0;
  }

  if (action === 'delete') {
    const forceFlag = extractBoolFlag(actionArgs, 'force', 'f');
    const id = forceFlag.rest[0];
    if (!id) {
      ctx.stderr.write('Usage: secureyeoman risk departments delete <id> [--force]\n');
      return 1;
    }
    const qs = forceFlag.value ? '?force=true' : '';
    const res = await apiCall(baseUrl, `/api/v1/risk/departments/${encodeURIComponent(id)}${qs}`, {
      method: 'DELETE',
      token,
    });
    if (!res.ok) {
      ctx.stderr.write(`Failed to delete department: ${apiErrorMessage(res)}\n`);
      return 1;
    }
    ctx.stdout.write(
      jsonOutput ? JSON.stringify(res.data, null, 2) + '\n' : `  Deleted department ${id}\n`
    );
    return 0;
  }

  ctx.stderr.write(`Unknown departments action: ${action}\n`);
  return 1;
}

// ── Register ───────────────────────────────────────────────────

async function runRegister(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean,
  args: string[]
): Promise<number> {
  const [action, actionArgs] = splitAction(args);

  if (action === 'list') {
    const params = new URLSearchParams({ limit: '100' });
    for (const [name, value] of Object.entries(registerFilters(actionArgs))) {
      if (value) params.set(name, value);
    }

    const res = await apiCall(baseUrl, `/api/v1/risk/register?${params.toString()}`, { token });
    if (!res.ok) {
      ctx.stderr.write(`Failed to fetch register entries: ${apiErrorMessage(res)}\n`);
      return 1;
    }
    if (jsonOutput) {
      ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
      return 0;
    }

    const c = colorContext(ctx.stdout);
    const { items = [], total } = res.data as any;
    if (items.length === 0) {
      ctx.stdout.write('  No register entries found.\n');
      return 0;
    }

    ctx.stdout.write(`\n  ${c.bold('Risk Register')} (${formatCount(items.length, total)})\n\n`);
    for (const e of items) {
      const severityColor =
        e.severity === 'critical' ? c.red : e.severity === 'high' ? c.yellow : c.dim;
      ctx.stdout.write(
        `  ${c.cyan(e.id)}  ${severityColor(`[${e.severity}]`)}  ${e.title}  ${c.dim(`(${e.status}, score=${e.riskScore})`)}\n`
      );
    }
    ctx.stdout.write('\n');
    return 0;
  }

  if (action === 'show') {
    const id = actionArgs[0];
    if (!id) {
      ctx.stderr.write('Usage: secureyeoman risk register show <id>\n');
      return 1;
    }
    const res = await apiCall(baseUrl, `/api/v1/risk/register/${encodeURIComponent(id)}`, {
      token,
    });
    if (!res.ok) {
      ctx.stderr.write(`Failed to fetch register entry: ${apiErrorMessage(res)}\n`);
      return 1;
    }
    if (jsonOutput) {
      ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
      return 0;
    }

    const e = (res.data as any)?.entry;
    const c = colorContext(ctx.stdout);
    ctx.stdout.write(`\n  ${c.bold(e.title)}\n`);
    ctx.stdout.write(
      `  ${c.dim('Category:')} ${e.category}  ${c.dim('Severity:')} ${e.severity}\n`
    );
    ctx.stdout.write(
      `  ${c.dim('Likelihood:')} ${e.likelihood}  ${c.dim('Impact:')} ${e.impact}  ${c.dim('Score:')} ${e.riskScore}\n`
    );
    ctx.stdout.write(`  ${c.dim('Status:')} ${e.status}  ${c.dim('Owner:')} ${e.owner ?? '—'}\n`);
    if (e.description) ctx.stdout.write(`  ${c.dim('Description:')} ${e.description}\n`);
    ctx.stdout.write('\n');
    return 0;
  }

  if (action === 'create') {
    let rest = actionArgs;
    const deptFlag = extractFlag(rest, 'department', 'd');
    rest = deptFlag.rest;
    const titleFlag = extractFlag(rest, 'title', 't');
    rest = titleFlag.rest;
    const catFlag = extractFlag(rest, 'category', 'c');
    rest = catFlag.rest;
    const sevFlag = extractFlag(rest, 'severity', 's');
    rest = sevFlag.rest;
    const likFlag = extractFlag(rest, 'likelihood', 'l');
    rest = likFlag.rest;
    const impFlag = extractFlag(rest, 'impact', 'i');

    if (
      !deptFlag.value ||
      !titleFlag.value ||
      !catFlag.value ||
      !sevFlag.value ||
      !likFlag.value ||
      !impFlag.value
    ) {
      ctx.stderr.write(
        'Required: --department, --title, --category, --severity, --likelihood, --impact\n'
      );
      return 1;
    }

    const res = await apiCall(baseUrl, '/api/v1/risk/register', {
      method: 'POST',
      token,
      body: {
        departmentId: deptFlag.value,
        title: titleFlag.value,
        category: catFlag.value,
        severity: sevFlag.value,
        likelihood: Number(likFlag.value),
        impact: Number(impFlag.value),
      },
    });
    if (!res.ok) {
      ctx.stderr.write(`Failed to create entry: ${apiErrorMessage(res)}\n`);
      return 1;
    }
    if (jsonOutput) {
      ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
      return 0;
    }
    const entry = (res.data as any)?.entry;
    ctx.stdout.write(`  Created entry ${entry.id} — ${entry.title} (score=${entry.riskScore})\n`);
    return 0;
  }

  if (action === 'close') {
    const id = actionArgs[0];
    if (!id) {
      ctx.stderr.write('Usage: secureyeoman risk register close <id>\n');
      return 1;
    }
    const res = await apiCall(baseUrl, `/api/v1/risk/register/${encodeURIComponent(id)}/close`, {
      method: 'PATCH',
      token,
    });
    if (!res.ok) {
      ctx.stderr.write(`Failed to close entry: ${apiErrorMessage(res)}\n`);
      return 1;
    }
    ctx.stdout.write(
      jsonOutput ? JSON.stringify(res.data, null, 2) + '\n' : `  Closed entry ${id}\n`
    );
    return 0;
  }

  if (action === 'delete') {
    const id = actionArgs[0];
    if (!id) {
      ctx.stderr.write('Usage: secureyeoman risk register delete <id>\n');
      return 1;
    }
    const res = await apiCall(baseUrl, `/api/v1/risk/register/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      token,
    });
    if (!res.ok) {
      ctx.stderr.write(`Failed to delete entry: ${apiErrorMessage(res)}\n`);
      return 1;
    }
    ctx.stdout.write(
      jsonOutput ? JSON.stringify(res.data, null, 2) + '\n' : `  Deleted entry ${id}\n`
    );
    return 0;
  }

  ctx.stderr.write(`Unknown register action: ${action}\n`);
  return 1;
}

// ── Heatmap ────────────────────────────────────────────────────

async function runHeatmap(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean
): Promise<number> {
  const res = await apiCall(baseUrl, '/api/v1/risk/heatmap', { token });
  if (!res.ok) {
    ctx.stderr.write(`Failed to fetch heatmap: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }

  const c = colorContext(ctx.stdout);
  const cells = (res.data as any)?.cells ?? [];
  if (cells.length === 0) {
    ctx.stdout.write('  No heatmap data available.\n');
    return 0;
  }

  ctx.stdout.write(`\n  ${c.bold('Risk Heatmap')}\n\n`);
  for (const cell of cells) {
    const indicator = cell.breached ? c.red('!') : c.green(' ');
    ctx.stdout.write(
      `  ${indicator} ${cell.departmentName.padEnd(20)} ${cell.domain.padEnd(15)} ${String(cell.score.toFixed(1)).padStart(6)} / ${cell.threshold}\n`
    );
  }
  ctx.stdout.write('\n');
  return 0;
}

// ── Summary ────────────────────────────────────────────────────

async function runSummary(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean
): Promise<number> {
  const res = await apiCall(baseUrl, '/api/v1/risk/summary', { token });
  if (!res.ok) {
    ctx.stderr.write(`Failed to fetch summary: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }

  const c = colorContext(ctx.stdout);
  const s = (res.data as any)?.summary;
  ctx.stdout.write(`\n  ${c.bold('Executive Risk Summary')}\n\n`);
  ctx.stdout.write(`  ${c.dim('Departments:')}       ${s.totalDepartments}\n`);
  ctx.stdout.write(`  ${c.dim('Open risks:')}        ${s.totalOpenRisks}\n`);
  ctx.stdout.write(`  ${c.dim('Overdue risks:')}     ${s.totalOverdueRisks}\n`);
  ctx.stdout.write(`  ${c.dim('Critical risks:')}    ${s.totalCriticalRisks}\n`);
  ctx.stdout.write(`  ${c.dim('Appetite breaches:')} ${s.appetiteBreaches}\n`);
  ctx.stdout.write(`  ${c.dim('Average score:')}     ${s.averageScore.toFixed(1)}\n`);

  if (s.departments?.length > 0) {
    ctx.stdout.write(`\n  ${c.bold('Per Department')}\n\n`);
    for (const d of s.departments) {
      const flag = d.breached ? c.red(' BREACH') : '';
      ctx.stdout.write(
        `  ${d.name.padEnd(25)} score=${String(d.overallScore.toFixed(1)).padStart(5)}  open=${String(d.openRisks).padStart(3)}${flag}\n`
      );
    }
  }
  ctx.stdout.write('\n');
  return 0;
}

// ── Report ──────────────────────────────────────────────────

async function runReport(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  args: string[]
): Promise<number> {
  const fmtResult = extractFlag(args, 'format');
  args = fmtResult.rest;
  const format = fmtResult.value ?? 'json';

  const outputResult = extractFlag(args, 'output');
  args = outputResult.rest;
  const outputFile = outputResult.value;

  const target = args[0];
  // The server takes an unknown format for json.
  if (!target || !REPORT_FORMATS.includes(format)) {
    ctx.stderr.write(
      'Usage: risk report <dept-id|executive|register> [--format md|html|csv|json] [--output file]\n'
    );
    return 1;
  }

  let url: string;
  if (target === 'executive') {
    url = `/api/v1/risk/reports/executive?format=${encodeURIComponent(format)}`;
  } else if (target === 'register') {
    url = `/api/v1/risk/reports/register?format=${encodeURIComponent(format)}`;
  } else {
    url = `/api/v1/risk/reports/department/${encodeURIComponent(target)}?format=${encodeURIComponent(format)}`;
  }

  const res = await apiCall(baseUrl, url, { token });
  if (!res.ok) {
    ctx.stderr.write(`Failed to generate report: ${apiErrorMessage(res)}\n`);
    return 1;
  }

  const content = typeof res.data === 'string' ? res.data : JSON.stringify(res.data, null, 2);

  if (outputFile) {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(outputFile, content, 'utf-8');
    ctx.stdout.write(`Report written to ${outputFile}\n`);
  } else {
    ctx.stdout.write(content + '\n');
  }
  return 0;
}

// ── Local (cold-start) mode ─────────────────────────────────────────

async function runLocalRisk(
  ctx: CommandContext,
  sub: string,
  jsonOutput: boolean,
  args: string[]
): Promise<number> {
  const { liteBootstrap } = await import('../lite-bootstrap.js');
  const liteCtx = await liteBootstrap({ skipMigrations: true });

  try {
    const { DepartmentRiskStorage } =
      await import('../../risk-assessment/department-risk-storage.js');
    const { DepartmentRiskManager } =
      await import('../../risk-assessment/department-risk-manager.js');
    const storage = new DepartmentRiskStorage();
    const manager = new DepartmentRiskManager({ storage, pool: liteCtx.pool });

    if (sub === 'summary') {
      const summary = await manager.getExecutiveSummary();
      if (jsonOutput) {
        ctx.stdout.write(JSON.stringify({ summary }, null, 2) + '\n');
        return 0;
      }
      const c = colorContext(ctx.stdout);
      ctx.stdout.write(`\n  ${c.bold('Executive Risk Summary (local)')}\n\n`);
      ctx.stdout.write(`  ${c.dim('Departments:')}       ${summary.totalDepartments}\n`);
      ctx.stdout.write(`  ${c.dim('Open risks:')}        ${summary.totalOpenRisks}\n`);
      ctx.stdout.write(`  ${c.dim('Overdue risks:')}     ${summary.totalOverdueRisks}\n`);
      ctx.stdout.write(`  ${c.dim('Critical risks:')}    ${summary.totalCriticalRisks}\n`);
      ctx.stdout.write(`  ${c.dim('Appetite breaches:')} ${summary.appetiteBreaches}\n`);
      ctx.stdout.write(`  ${c.dim('Average score:')}     ${summary.averageScore.toFixed(1)}\n`);
      ctx.stdout.write('\n');
      return 0;
    }

    if (sub === 'departments') {
      const [action] = splitAction(args);
      if (action === 'list') {
        const { items, total } = await storage.listDepartments();
        if (jsonOutput) {
          ctx.stdout.write(JSON.stringify({ items, total }, null, 2) + '\n');
          return 0;
        }
        const c = colorContext(ctx.stdout);
        if (items.length === 0) {
          ctx.stdout.write('  No departments found.\n');
          return 0;
        }
        const count = formatCount(items.length, total);
        ctx.stdout.write(`\n  ${c.bold('Departments (local)')} (${count})\n\n`);
        for (const d of items) {
          ctx.stdout.write(`  ${c.cyan(d.id)}  ${d.name}\n`);
        }
        ctx.stdout.write('\n');
        return 0;
      }
      ctx.stderr.write(`--local departments only supports 'list'\n`);
      return 1;
    }

    if (sub === 'register') {
      const [action, actionArgs] = splitAction(args);
      if (action === 'list') {
        const { items, total } = await storage.listRegisterEntries(registerFilters(actionArgs));
        if (jsonOutput) {
          ctx.stdout.write(JSON.stringify({ items, total }, null, 2) + '\n');
          return 0;
        }
        const c = colorContext(ctx.stdout);
        if (items.length === 0) {
          ctx.stdout.write('  No register entries found.\n');
          return 0;
        }
        const count = formatCount(items.length, total);
        ctx.stdout.write(`\n  ${c.bold('Risk Register (local)')} (${count})\n\n`);
        for (const e of items) {
          const severityColor =
            e.severity === 'critical' ? c.red : e.severity === 'high' ? c.yellow : c.dim;
          ctx.stdout.write(
            `  ${c.cyan(e.id)}  ${severityColor(`[${e.severity}]`)}  ${e.title}  ${c.dim(`(${e.status})`)}\n`
          );
        }
        ctx.stdout.write('\n');
        return 0;
      }
      ctx.stderr.write(`--local register only supports 'list'\n`);
      return 1;
    }

    ctx.stderr.write(`Unknown local subcommand: ${sub}\n`);
    return 1;
  } catch (err) {
    // A refused connection to "localhost" has no message, only a code.
    const reason = errorToString(err) || String((err as NodeJS.ErrnoException).code);
    ctx.stderr.write(`Local mode error: ${reason}\n`);
    return 1;
  } finally {
    await liteCtx.cleanup();
  }
}
