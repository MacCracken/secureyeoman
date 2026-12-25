/**
 * Status Command — Display overview of a running SecureYeoman instance.
 */

import type { Command, CommandContext } from '../router.js';
import {
  extractBoolFlag,
  extractCommonFlags,
  formatUptime,
  apiCall,
  apiErrorMessage,
  colorContext,
} from '../utils.js';

export const statusCommand: Command = {
  name: 'status',
  description: 'Show server status overview',
  usage: 'secureyeoman status [--url URL] [--token TOKEN] [--profile] [--json]',

  async run(ctx: CommandContext): Promise<number> {
    let argv = ctx.argv;

    const helpResult = extractBoolFlag(argv, 'help', 'h');
    if (helpResult.value) {
      ctx.stdout.write(`
Usage: ${this.usage}

Display a summary of a running SecureYeoman instance.

Options:
      --url <url>    Server URL (default: http://127.0.0.1:18789)
      --token <tok>  Auth token (default: SECUREYEOMAN_TOKEN), for the agent and the security policy
      --profile      Show memory/resource profiling data
      --json         Output raw JSON
  -h, --help         Show this help
\n`);
      return 0;
    }
    argv = helpResult.rest;

    const profileResult = extractBoolFlag(argv, 'profile');
    argv = profileResult.rest;
    const showProfile = profileResult.value;

    const { baseUrl, token, json: jsonOutput } = extractCommonFlags(argv);

    try {
      // The server answers 503 with the same body when a check fails.
      const healthRes = await apiCall(baseUrl, '/health');
      const health = healthRes.data as Record<string, unknown>;
      if (typeof health?.status !== 'string') {
        ctx.stderr.write(`No status from ${baseUrl}: ${apiErrorMessage(healthRes)}\n`);
        return 1;
      }

      const [personalityRes, policyRes, agentConfigRes, profileRes] = await Promise.all([
        apiCall(baseUrl, '/api/v1/soul/personality', { token }).catch(() => null),
        apiCall(baseUrl, '/api/v1/security/policy', { token }).catch(() => null),
        apiCall(baseUrl, '/api/v1/agents/config', { token }).catch(() => null),
        showProfile ? apiCall(baseUrl, '/health/deep').catch(() => null) : null,
      ]);
      const data = (res: typeof healthRes | null) =>
        res?.ok ? (res.data as Record<string, unknown>) : null;
      const personality = data(personalityRes);
      const policy = data(policyRes);
      const agentConfig = data(agentConfigRes);
      const profile = data(profileRes);

      const refused = [personalityRes, policyRes, agentConfigRes, profileRes].find(
        (res) => res && !res.ok
      );
      if (refused) ctx.stderr.write(`Some of the status is missing: ${apiErrorMessage(refused)}\n`);

      if (jsonOutput) {
        ctx.stdout.write(
          JSON.stringify(
            { health, personality, policy, agentConfig, ...(showProfile && { profile }) },
            null,
            2
          ) + '\n'
        );
        return health.status === 'ok' ? 0 : 1;
      }

      // Format human-readable output
      const c = colorContext(ctx.stdout);
      const statusStr = health.status === 'ok' ? 'OK' : 'ERROR';
      const version = (health.version as string) ?? 'unknown';
      const uptime = formatUptime((health.uptime as number) ?? 0);

      const activePersonality = personality?.personality as Record<string, unknown> | null;
      // Without an answer the setting is unknown, not off.
      const setting = (value: unknown, on: string, off: string): string =>
        typeof value === 'boolean' ? (value ? c.green(on) : c.red(off)) : 'unknown';

      const statusLabel = statusStr === 'OK' ? c.green('OK') : c.red('ERROR');

      ctx.stdout.write(`
  SecureYeoman Status

    Server:       ${baseUrl}
    Status:       ${statusLabel}
    Version:      ${version}
    Uptime:       ${uptime}

    Agent:        ${activePersonality ? String(activePersonality.name) : 'unknown'}
    Personality:  ${activePersonality ? `Active (id: ${String(activePersonality.id)})` : personality ? 'None' : 'unknown'}

    Security:
      Sub-Agents:   ${setting(policy?.allowSubAgents, 'Enabled', 'Disabled')}
      Policy:       ${setting(agentConfig?.allowedBySecurityPolicy, 'Allowed', 'Restricted')}
\n`);

      if (profile) {
        ctx.stdout.write('    Resource Profile:\n');
        const components = (profile.components ?? {}) as Record<
          string,
          { ok: boolean; detail?: string }
        >;
        for (const [name, { ok, detail }] of Object.entries(components)) {
          const label = ok ? c.green('ok') : c.yellow('failed');
          ctx.stdout.write(`      ${name.padEnd(24)} ${label}${detail ? ` — ${detail}` : ''}\n`);
        }
        const m = profile.memory as Record<string, number> | undefined;
        if (m) {
          ctx.stdout.write(`\n      ${c.dim('RSS:')}        ${formatBytes(m.rss ?? 0)}\n`);
          ctx.stdout.write(`      ${c.dim('Heap Used:')}  ${formatBytes(m.heapUsed ?? 0)}\n`);
          ctx.stdout.write(`      ${c.dim('Heap Total:')} ${formatBytes(m.heapTotal ?? 0)}\n`);
          ctx.stdout.write(`      ${c.dim('External:')}   ${formatBytes(m.external ?? 0)}\n`);
        }
        ctx.stdout.write('\n');
      }

      return statusStr === 'OK' ? 0 : 1;
    } catch (err) {
      ctx.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  },
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
