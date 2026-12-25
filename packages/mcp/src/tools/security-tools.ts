/**
 * Security Tools — Kali Linux security tooling exposed as MCP tools.
 *
 * Requires MCP_EXPOSE_SECURITY_TOOLS=true and MCP_ALLOWED_TARGETS to be set.
 *
 * Supports two deployment modes:
 *   native      — tools are invoked directly from the host PATH
 *   docker-exec — tools are invoked via `docker exec` into a running container
 *
 * Use `secureyeoman security setup` to provision the docker-exec container.
 *
 * Active tools (those that reach out to a target) enforce scope validation
 * against MCP_ALLOWED_TARGETS before executing. Passive/offline tools skip it.
 */

import { execFile, type ChildProcess } from 'node:child_process';
import { isIP, isIPv4 } from 'node:net';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { McpServiceConfig } from '@secureyeoman/shared';
import type { ToolMiddleware } from './index.js';
import { wrapToolHandler, textResponse, errorResponse, type ToolResult } from './tool-utils.js';

const MAX_OUTPUT = 10 * 1024 * 1024; // 10MB
const TOOL_TIMEOUT = 120_000; // 2 minutes
const SHODAN_TIMEOUT = 30_000;

// ─── Helpers ────────────────────────────────────────────────────────────────

class ScopeViolationError extends Error {
  constructor(target: string, allowed: string[]) {
    super(
      `Target "${target}" is outside the declared scope. ` +
        `Allowed targets: ${allowed.length > 0 ? allowed.join(', ') : '(none configured)'}. ` +
        `Configure MCP_ALLOWED_TARGETS to include this target.`
    );
    this.name = 'ScopeViolationError';
  }
}

/**
 * Check whether a dotted-decimal IPv4 address falls within a CIDR range.
 * Returns false for any malformed input — fail-closed.
 * Exported for unit testing.
 */
export function isIpInCidr(ip: string, cidr: string): boolean {
  const [network, bitsStr] = cidr.split('/');
  if (bitsStr === undefined) return false;
  if (!/^\d{1,2}$/.test(bitsStr)) return false;
  const bits = Number(bitsStr);
  if (bits > 32) return false;
  // Strict: a leading zero makes an octet octal for the tools, decimal for us.
  if (!isIPv4(ip) || !network || !isIPv4(network)) return false;
  const toNum = (s: string): number =>
    s.split('.').reduce((acc, octet) => ((acc << 8) + parseInt(octet, 10)) >>> 0, 0) >>> 0;
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (toNum(ip) & mask) === (toNum(network) & mask);
}

/**
 * Check whether a resolved target (IP or hostname) matches a single scope entry.
 * Entry forms:
 *   - `10.10.10.0/24`  → CIDR range match for IPv4 targets and ranges
 *   - `.example.com`   → domain suffix match (includes the apex)
 *   - `example.com`    → exact hostname or subdomain
 *   - `10.10.10.5`     → exact IP
 * A URL entry counts for its hostname if it has no path: no tool here can be
 * held to a path.
 * Exported for unit testing.
 */
export function matchesScope(rawTarget: string, rawEntry: string): boolean {
  const target = rawTarget.toLowerCase();
  const entry = rawEntry.toLowerCase().replace(/^https?:\/\/([^/]+)\/?$/, '$1');
  if (entry === target) return true;
  // CIDR range
  if (entry.includes('/')) {
    const [address = '', bits] = target.split('/');
    const isRangeWithin = bits === undefined || Number(bits) >= Number(entry.split('/')[1]);
    return isRangeWithin && isIpInCidr(address, entry);
  }
  // Domain suffix (entry starts with '.')
  if (entry.startsWith('.')) return target.endsWith(entry) || target === entry.slice(1);
  // Subdomain of entry
  return target.endsWith(`.${entry}`);
}

/** Wildcard — explicit lab/CTF acknowledgement */
function isUnrestricted(config: McpServiceConfig): boolean {
  return config.allowedTargets.includes('*');
}

function validateTarget(target: string, config: McpServiceConfig): void {
  const { allowedTargets } = config;

  if (allowedTargets.length === 0) {
    throw new ScopeViolationError(target, []);
  }

  if (isUnrestricted(config)) return;

  const ok = allowedTargets.some((entry) => matchesScope(target, entry));

  if (!ok) {
    throw new ScopeViolationError(target, allowedTargets);
  }
}

const HOSTNAME = /^[a-z0-9_]([a-z0-9._-]*[a-z0-9_])?$/i;

/** A host, or an IPv4 range where the tool takes one, after the scope check. */
function hostTarget(target: string, config: McpServiceConfig, allowRange = false): string {
  const [network = '', bits, ...rest] = target.split('/');
  const isRange =
    allowRange && rest.length === 0 && isIPv4(network) && /^\d{1,2}$/.test(bits ?? '');
  if (!isIP(target) && !HOSTNAME.test(target) && !isRange) {
    throw new Error(
      `"${target}" is not a valid target: give one hostname or IP address` +
        (allowRange ? ' or an IPv4 CIDR range.' : '.')
    );
  }
  validateTarget(target, config);
  return target;
}

/**
 * A web target after the scope check. The tool receives the parsed form, so that
 * it cannot read another host out of the text than the one checked here.
 */
function urlTarget(target: string, config: McpServiceConfig): { host: string; url: string } {
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(target) ? target : `http://${target}`);
  } catch {
    throw new Error(`"${target}" is not a valid URL or hostname.`);
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!['http:', 'https:'].includes(url.protocol) || (!isIP(host) && !HOSTNAME.test(host))) {
    throw new Error(`"${target}" is not a valid http(s) URL or hostname.`);
  }
  validateTarget(host, config);
  // nuclei splits its target at commas.
  return { host, url: url.href.replaceAll(',', '%2C') };
}

/** An argument the tool reads by position, where a leading dash makes it an option. */
function positional(name: string, value: string): string {
  if (!value || value.startsWith('-')) throw new Error(`Invalid ${name}: "${value}"`);
  return value;
}

const NUMBER = /^\d+$/;
const DURATION = /^\d+(\.\d+)?(ms|s|m|h)?$/;
const PORTS = /^[\w:,[\]*-]+$/;

/** nmap options without a value. */
const NMAP_SWITCHES =
  /^(-s[STAWMUNFXYZOnLVC]+|-P[nEPM]|-P[SAUY][\d,-]*|-T[0-5]|-v+|-[AFORnr6]|--(open|reason|traceroute|version-light|version-all|osscan-limit|osscan-guess|disable-arp-ping))$/;

/**
 * nmap options with a value, and what the value may look like. Options that name
 * a host (-iL, -D, -S, -sI, -b, --proxies, --dns-servers), read or write files
 * (-o*, --datadir) or pass data to scripts are left out on purpose.
 */
const NMAP_VALUES = new Map<string, RegExp>([
  ['-p', PORTS],
  ['--exclude-ports', PORTS],
  ['--top-ports', NUMBER],
  ['-T', /^[0-5]$/],
  ['-g', NUMBER],
  ['--source-port', NUMBER],
  ['--exclude', /^[\w.,/-]+$/],
  ['--script', /^[a-z0-9-]+(,[a-z0-9-]+)*$/],
  ['--script-timeout', DURATION],
  ['--version-intensity', /^\d$/],
  ['--max-retries', NUMBER],
  ['--max-os-tries', NUMBER],
  ['--host-timeout', DURATION],
  ['--scan-delay', DURATION],
  ['--max-scan-delay', DURATION],
  ['--initial-rtt-timeout', DURATION],
  ['--min-rtt-timeout', DURATION],
  ['--max-rtt-timeout', DURATION],
  ['--min-rate', NUMBER],
  ['--max-rate', NUMBER],
  ['--min-parallelism', NUMBER],
  ['--max-parallelism', NUMBER],
  ['--min-hostgroup', NUMBER],
  ['--max-hostgroup', NUMBER],
]);

/** Script groups that reach hosts besides the target (some "safe" ones broadcast) or attack it. */
const NMAP_SCRIPTS_REFUSED =
  /^(all|broadcast|discovery|dos|exploit|external|fuzzer|intrusive|safe|(broadcast|targets)-.*)$/;

/**
 * Turn the caller's flags into arguments nmap can only read as the options we
 * know: any other word would be one more target, outside the scope check.
 */
function nmapFlags(flags: string, config: McpServiceConfig): string[] {
  const args: string[] = [];
  const words = flags.split(/\s+/).filter(Boolean);
  while (words.length > 0) {
    const word = words.shift()!;
    if (NMAP_SWITCHES.test(word)) {
      args.push(word);
      continue;
    }
    const attached = /^(--[a-z-]+)=(.*)$/.exec(word) ?? /^(-p)(.+)$/.exec(word);
    const option = attached?.[1] ?? word;
    const pattern = NMAP_VALUES.get(option);
    if (!pattern) throw new Error(`nmap flag not allowed: "${word}"`);
    const value = attached?.[2] ?? words.shift() ?? '';
    if (!pattern.test(value)) throw new Error(`Invalid value for nmap ${option}: "${value}"`);
    if (option === '--script') {
      for (const script of value.split(',')) {
        if (NMAP_SCRIPTS_REFUSED.test(script)) {
          throw new Error(`nmap script not allowed: "${script}"`);
        }
        if (/^(.+-)?brute$/.test(script) && !config.allowBruteForce) {
          throw new Error(`nmap script "${script}" requires MCP_ALLOW_BRUTE_FORCE=true.`);
        }
      }
    }
    args.push(option, value);
  }
  return args;
}

interface ToolRun {
  stdout: string;
  stderr: string;
  /** null when the process was ended by a signal. */
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
}

function toolCommand(config: McpServiceConfig, bin: string, args: string[]): [string, string[]] {
  if (config.securityToolsMode !== 'docker-exec') return [bin, args];
  // Ending `docker exec` leaves the process in the container running, so the
  // limit has to be applied in there.
  const limit = ['timeout', '-k', '5', String(TOOL_TIMEOUT / 1000)];
  return ['docker', ['exec', '-i', config.securityToolsContainer, ...limit, bin, ...args]];
}

function runTool(config: McpServiceConfig, bin: string, args: string[]): Promise<ToolRun> {
  const inContainer = config.securityToolsMode === 'docker-exec';
  const [cmd, cmdArgs] = toolCommand(config, bin, args);

  return new Promise((resolve, reject) => {
    let child: ChildProcess | undefined;
    // eslint-disable-next-line prefer-const -- the callback may run before the assignment
    child = execFile(
      cmd,
      cmdArgs,
      { maxBuffer: MAX_OUTPUT, timeout: inContainer ? TOOL_TIMEOUT + 15_000 : TOOL_TIMEOUT },
      (error, stdout, stderr) => {
        const code = error?.code as string | number | null | undefined;
        // Too much output also ends the process; anything else with a text code
        // means that it never started.
        const overflowed = code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
        if (error && typeof code === 'string' && !overflowed) {
          reject(new Error(`Cannot run ${cmd}: ${error.message}`));
          return;
        }
        const exitCode = typeof code === 'number' ? code : error ? null : 0;
        resolve({
          stdout: overflowed ? `${stdout}\n...[truncated]` : stdout,
          stderr,
          exitCode,
          signal: error?.signal ?? null,
          // A tool may catch the signal and exit with 0, so the error alone does not tell.
          timedOut: (child?.killed === true && !overflowed) || (inContainer && exitCode === 124),
        });
      }
    );
  });
}

function formatSecResult(
  tool: string,
  target: string,
  command: string,
  stdout: string,
  stderr: string,
  envelope?: string
): string {
  const parts: string[] = [`Tool: ${tool}`, `Target: ${target}`, `Command: ${command}`, '---'];
  if (stdout.trim()) parts.push(stdout.trim());
  if (stderr.trim()) parts.push(`stderr:\n${stderr.trim()}`);
  if (!stdout.trim() && !stderr.trim()) parts.push('(no output)');
  if (envelope) parts.push(`---JSON---\n${envelope}`);
  return parts.join('\n');
}

// ─── Output Parsers ───────────────────────────────────────────────────────────

export interface NmapResult {
  hosts: {
    ip: string;
    hostname: string;
    ports: { port: number; protocol: string; state: string; service: string; version: string }[];
  }[];
}

export function parseNmapXml(xml: string): NmapResult {
  const result: NmapResult = { hosts: [] };
  try {
    const hostMatches = xml.match(/<host\b[^>]*>([\s\S]*?)<\/host>/g);
    if (!hostMatches) return result;
    for (const hostBlock of hostMatches) {
      const addrMatch = /<address\s+addr="([^"]+)"\s+addrtype="ipv4"/.exec(hostBlock);
      const hostnameMatch = /<hostname\s+name="([^"]+)"/.exec(hostBlock);
      const ip = addrMatch?.[1] ?? '';
      const hostname = hostnameMatch?.[1] ?? ip;
      const ports: NmapResult['hosts'][0]['ports'] = [];
      const portBlocks = hostBlock.match(/<port\b[^>]*>([\s\S]*?)<\/port>/g);
      if (portBlocks) {
        for (const pb of portBlocks) {
          const portIdMatch = /portid="(\d+)"/.exec(pb);
          const protocolMatch = /protocol="(\w+)"/.exec(pb);
          const stateMatch = /<state\s+state="(\w+)"/.exec(pb);
          const serviceMatch = /<service\s+name="([^"]+)"/.exec(pb);
          const versionMatch = /version="([^"]+)"/.exec(pb);
          if (portIdMatch?.[1]) {
            ports.push({
              port: parseInt(portIdMatch[1], 10),
              protocol: protocolMatch?.[1] ?? 'tcp',
              state: stateMatch?.[1] ?? 'unknown',
              service: serviceMatch?.[1] ?? '',
              version: versionMatch?.[1] ?? '',
            });
          }
        }
      }
      result.hosts.push({ ip, hostname, ports });
    }
  } catch {
    // Return partial results on parse error
  }
  return result;
}

export interface SqlmapResult {
  injectable: { parameter: string; type: string }[];
  dbms: string | null;
}

export function parseSqlmapOutput(text: string): SqlmapResult {
  const result: SqlmapResult = { injectable: [], dbms: null };
  try {
    const paramMatches = text.matchAll(/Parameter:\s+(\S+)[^\n]*\n\s+Type:\s+([^\n]+)/g);
    for (const m of paramMatches) {
      const parameter = m[1] ?? '';
      const type = (m[2] ?? '').trim();
      result.injectable.push({ parameter, type });
    }
    const dbmsMatch = /back-end DBMS:\s+([^\n]+)/i.exec(text);
    if (dbmsMatch?.[1]) result.dbms = dbmsMatch[1].trim();
  } catch {
    // Return partial results
  }
  return result;
}

export interface NucleiResult {
  findings: { templateId: string; severity: string; host: string; matched: string; name: string }[];
}

export function parseNucleiJsonl(text: string): NucleiResult {
  const result: NucleiResult = { findings: [] };
  const lines = text.split('\n').filter(Boolean);
  for (const line of lines) {
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      result.findings.push({
        templateId: (obj['template-id'] as string) ?? '',
        severity: ((obj.info as Record<string, unknown>)?.severity as string) ?? '',
        host: (obj.host as string) ?? '',
        matched: (obj['matched-at'] as string) ?? '',
        name: ((obj.info as Record<string, unknown>)?.name as string) ?? '',
      });
    } catch {
      // Skip malformed lines
    }
  }
  return result;
}

export interface GobusterResult {
  found: string[];
  mode: 'dir' | 'dns' | 'vhost';
}

export function parseGobusterOutput(
  text: string,
  mode: 'dir' | 'dns' | 'vhost' = 'dir'
): GobusterResult {
  const found: string[] = [];
  const lines = text.split('\n');
  for (const line of lines) {
    const trimmed = line.trim().replace(/^Found:\s*/i, '');
    if (
      trimmed.startsWith('/') ||
      (mode !== 'dir' && trimmed.length > 0 && !trimmed.startsWith('='))
    ) {
      // Extract just the path/hostname from gobuster output lines
      const match = /^(\S+)/.exec(trimmed);
      if (match?.[1]) found.push(match[1]);
    }
  }
  return { found, mode };
}

export interface HydraResult {
  credentials: { login: string; password: string; host: string; port: string; service: string }[];
}

export function parseHydraOutput(text: string): HydraResult {
  const result: HydraResult = { credentials: [] };
  // Lines like: [22][ssh] host: 10.x.x.x   login: root   password: toor
  const lineRe = /\[(\d+)\]\[(\w[\w-]*)\]\s+host:\s+(\S+)\s+login:\s+(\S+)\s+password:\s+(\S+)/g;
  const matches = text.matchAll(lineRe);
  for (const m of matches) {
    result.credentials.push({
      port: m[1] ?? '',
      service: m[2] ?? '',
      host: m[3] ?? '',
      login: m[4] ?? '',
      password: m[5] ?? '',
    });
  }
  return result;
}

interface Scan {
  bin: string;
  /** What the report names as the target. */
  target: string;
  args: string[];
  parse?: (stdout: string) => unknown;
  /** Exit codes besides 0 with which the tool reports a finished run. */
  finishedCodes?: number[];
}

/** Run a tool and report it; a run that failed or was cut short is an error, with its output. */
async function runScan(config: McpServiceConfig, scan: Scan): Promise<ToolResult> {
  const { bin, target, args } = scan;
  const run = await runTool(config, bin, args);
  const [cmd, cmdArgs] = toolCommand(config, bin, args);
  const command = [cmd, ...cmdArgs].join(' ');
  const finished =
    run.exitCode !== null && [0, ...(scan.finishedCodes ?? [])].includes(run.exitCode);
  const envelope = JSON.stringify({
    tool: bin,
    target,
    command,
    parsed: scan.parse?.(run.stdout) ?? null,
    exit_code: run.exitCode,
    signal: run.signal,
    timed_out: run.timedOut,
  });
  const report = formatSecResult(bin, target, command, run.stdout, run.stderr, envelope);
  if (finished && !run.timedOut) return textResponse(report);

  const reason = run.timedOut
    ? `was stopped at the ${TOOL_TIMEOUT / 1000} s limit`
    : run.exitCode === null
      ? 'was stopped before it finished'
      : `failed with exit code ${run.exitCode}`;
  return errorResponse(`${bin} ${reason}; anything reported below is incomplete.\n${report}`);
}

async function checkAvailable(config: McpServiceConfig, bin: string): Promise<boolean> {
  try {
    return (await runTool(config, 'which', [bin])).exitCode === 0;
  } catch {
    return false;
  }
}

const DISABLED_MSG =
  'Security tools are disabled. Set MCP_EXPOSE_SECURITY_TOOLS=true and configure MCP_ALLOWED_TARGETS.';

// ─── Registration ────────────────────────────────────────────────────────────

export async function registerSecurityTools(
  server: McpServer,
  config: McpServiceConfig,
  middleware: ToolMiddleware
): Promise<void> {
  // Guard: feature flag check at registration time
  if (!config.exposeSecurityTools) {
    // Register stub tools that return the disabled message so agents understand why
    const stubTools = [
      'sec_nmap',
      'sec_gobuster',
      'sec_ffuf',
      'sec_sqlmap',
      'sec_nikto',
      'sec_nuclei',
      'sec_whatweb',
      'sec_wpscan',
      'sec_hashcat',
      'sec_john',
      'sec_theharvester',
      'sec_dig',
      'sec_whois',
      'sec_shodan',
      'sec_hydra',
    ];
    for (const name of stubTools) {
      server.registerTool(
        name,
        { description: `Security tool (disabled). ${DISABLED_MSG}`, inputSchema: {} },
        wrapToolHandler(name, middleware, async () => errorResponse(DISABLED_MSG))
      );
    }
    return;
  }

  // Check availability of each binary concurrently
  const bins = [
    'nmap',
    'gobuster',
    'ffuf',
    'sqlmap',
    'nikto',
    'nuclei',
    'whatweb',
    'wpscan',
    'hashcat',
    'john',
    'theHarvester',
    'dig',
    'whois',
    'hydra',
  ];
  const availability = await Promise.all(bins.map((b) => checkAvailable(config, b)));
  const available = new Map(bins.map((b, i) => [b, availability[i]]));

  // To stderr: with the stdio transport, stdout carries the protocol.
  const log = (bin: string) => {
    const avail = available.get(bin);
    const status = avail ? 'available' : 'skipped (not found)';
    // eslint-disable-next-line no-console
    console.error(`[security-tools] ${bin}: ${status}`);
  };

  // ── Active tools (require target scope validation) ─────────────────────────

  // sec_nmap
  log('nmap');
  if (available.get('nmap')) {
    server.registerTool(
      'sec_nmap',
      {
        description: 'Run an nmap port/service scan against an authorized target',
        inputSchema: {
          target: z.string().describe('IP address, hostname, or CIDR range to scan'),
          ports: z.string().optional().describe('Port spec, e.g. "22,80,443" or "1-1000"'),
          flags: z.string().optional().describe('Additional nmap flags, e.g. "-sV -sC"'),
        },
      },
      wrapToolHandler('sec_nmap', middleware, async (args) => {
        const target = hostTarget(args.target, config, true);
        const nmapArgs = ['-v', '-oX', '-'];
        if (args.ports) {
          nmapArgs.push(...nmapFlags(`-p ${args.ports.replace(/\s+/g, '')}`, config));
        }
        if (args.flags) nmapArgs.push(...nmapFlags(args.flags, config));
        nmapArgs.push(target);
        return runScan(config, { bin: 'nmap', target, args: nmapArgs, parse: parseNmapXml });
      })
    );
  }

  // sec_gobuster
  log('gobuster');
  if (available.get('gobuster')) {
    server.registerTool(
      'sec_gobuster',
      {
        description:
          'Run gobuster directory, DNS, or vhost brute-force against an authorized target',
        inputSchema: {
          target: z.string().describe('Target URL or domain'),
          mode: z.enum(['dir', 'dns', 'vhost']).default('dir').describe('Scan mode'),
          wordlist: z.string().describe('Path to wordlist file'),
        },
      },
      wrapToolHandler('sec_gobuster', middleware, async (args) => {
        const { host, url } = urlTarget(args.target, config);
        const where = args.mode === 'dns' ? ['--domain', host] : ['-u', url];
        return runScan(config, {
          bin: 'gobuster',
          target: host,
          args: [positional('mode', args.mode), ...where, '-w', args.wordlist, '-q'],
          parse: (stdout) => parseGobusterOutput(stdout, args.mode),
        });
      })
    );
  }

  // sec_ffuf
  log('ffuf');
  if (available.get('ffuf')) {
    server.registerTool(
      'sec_ffuf',
      {
        description:
          'Run ffuf web fuzzer. Place FUZZ in the URL where the wordlist should substitute',
        inputSchema: {
          url: z.string().describe('URL with FUZZ placeholder, e.g. https://target.com/FUZZ'),
          wordlist: z.string().describe('Path to wordlist file'),
          filter: z.string().optional().describe('Filter expression, e.g. "status:404" to exclude'),
        },
      },
      wrapToolHandler('sec_ffuf', middleware, async (args) => {
        const { host, url } = urlTarget(args.url, config);
        const fuzzesHost = /^https?:\/\/[^/?#]*fuzz/i.test(url);
        // The wordlist would choose the host, and nothing would check it.
        if (fuzzesHost && !isUnrestricted(config)) {
          return errorResponse('FUZZ must be in the path or query of the URL, not in the host.');
        }
        // ffuf reads "file:KEYWORD" as a second placeholder, which the host may contain.
        if (/[:,]/.test(args.wordlist)) {
          return errorResponse(`Invalid wordlist: "${args.wordlist}"`);
        }
        // Parsing puts the host in lower case, where ffuf does not find its keyword.
        const ffufArgs = ['-u', fuzzesHost ? args.url : url, '-w', args.wordlist, '-s'];
        if (args.filter) ffufArgs.push('-fc', args.filter);
        return runScan(config, { bin: 'ffuf', target: host, args: ffufArgs });
      })
    );
  }

  // sec_sqlmap
  log('sqlmap');
  if (available.get('sqlmap')) {
    server.registerTool(
      'sec_sqlmap',
      {
        description:
          'Run sqlmap SQL injection detection (no --os-shell) against an authorized target',
        inputSchema: {
          url: z.string().describe('Target URL with parameters, e.g. https://target.com/page?id=1'),
          level: z.number().int().min(1).max(5).default(1).describe('Test level (1-5)'),
          risk: z.number().int().min(1).max(3).default(1).describe('Risk level (1-3)'),
        },
      },
      wrapToolHandler('sec_sqlmap', middleware, async (args) => {
        const { host, url } = urlTarget(args.url, config);
        // Explicitly block os-shell/os-cmd execution
        const sqlArgs = [
          '-u',
          url,
          '--level',
          String(args.level),
          '--risk',
          String(args.risk),
          '--batch',
          '--no-logging',
        ];
        // --batch answers "yes" to a redirect, wherever it leads.
        if (!isUnrestricted(config)) sqlArgs.push('--ignore-redirects');
        return runScan(config, {
          bin: 'sqlmap',
          target: host,
          args: sqlArgs,
          parse: parseSqlmapOutput,
        });
      })
    );
  }

  // sec_nikto
  log('nikto');
  if (available.get('nikto')) {
    server.registerTool(
      'sec_nikto',
      {
        description: 'Run nikto web vulnerability scanner against an authorized target',
        inputSchema: {
          target: z.string().describe('Target URL or hostname'),
        },
      },
      wrapToolHandler('sec_nikto', middleware, async (args) => {
        const { host, url } = urlTarget(args.target, config);
        return runScan(config, {
          bin: 'nikto',
          target: host,
          args: ['-h', url, '-nointeractive'],
          finishedCodes: [1],
        });
      })
    );
  }

  // sec_nuclei
  log('nuclei');
  if (available.get('nuclei')) {
    server.registerTool(
      'sec_nuclei',
      {
        description: 'Run nuclei template-based vulnerability scanner against an authorized target',
        inputSchema: {
          target: z.string().describe('Target URL'),
          tags: z.string().optional().describe('Comma-separated template tags, e.g. "cve,sqli"'),
        },
      },
      wrapToolHandler('sec_nuclei', middleware, async (args) => {
        const { host, url } = urlTarget(args.target, config);
        // Given only a host, nuclei looks for both http and https on it.
        const nucleiArgs = ['-u', args.target === host ? host : url, '-silent', '-j'];
        if (args.tags) nucleiArgs.push('-tags', args.tags);
        // Many templates follow redirects to any host.
        if (!isUnrestricted(config)) nucleiArgs.push('-follow-host-redirects');
        return runScan(config, {
          bin: 'nuclei',
          target: host,
          args: nucleiArgs,
          parse: parseNucleiJsonl,
        });
      })
    );
  }

  // sec_whatweb
  log('whatweb');
  if (available.get('whatweb')) {
    server.registerTool(
      'sec_whatweb',
      {
        description: 'Fingerprint web technologies on an authorized target',
        inputSchema: {
          target: z.string().describe('Target URL or hostname'),
        },
      },
      wrapToolHandler('sec_whatweb', middleware, async (args) => {
        const { host, url } = urlTarget(args.target, config);
        // WhatWeb follows redirects to any host unless told otherwise.
        const follow = `--follow-redirect=${isUnrestricted(config) ? 'always' : 'same-site'}`;
        return runScan(config, { bin: 'whatweb', target: host, args: [url, follow, '--quiet'] });
      })
    );
  }

  // sec_wpscan
  log('wpscan');
  if (available.get('wpscan')) {
    server.registerTool(
      'sec_wpscan',
      {
        description: 'Run WPScan WordPress vulnerability scanner against an authorized target',
        inputSchema: {
          target: z.string().describe('Target URL of a WordPress site'),
        },
      },
      wrapToolHandler('sec_wpscan', middleware, async (args) => {
        const { host, url } = urlTarget(args.target, config);
        return runScan(config, {
          bin: 'wpscan',
          target: host,
          args: ['--url', url, '--no-banner', '--quiet'],
          finishedCodes: [5], // vulnerabilities found
        });
      })
    );
  }

  // ── Passive/Offline tools (no scope validation required) ──────────────────

  // sec_hashcat
  log('hashcat');
  if (available.get('hashcat')) {
    server.registerTool(
      'sec_hashcat',
      {
        description: 'Attempt offline hash cracking with hashcat (no live brute-force)',
        inputSchema: {
          hash: z.string().describe('The hash string to crack'),
          mode: z
            .number()
            .int()
            .min(0)
            .describe('Hashcat mode number, e.g. 0 for MD5, 1000 for NTLM'),
          wordlist: z.string().describe('Path to wordlist file'),
        },
      },
      wrapToolHandler('sec_hashcat', middleware, async (args) => {
        const { mode, hash, wordlist } = args;
        return runScan(config, {
          bin: 'hashcat',
          target: '(offline)',
          args: [
            '-m',
            String(mode),
            positional('hash', hash),
            positional('wordlist', wordlist),
            '--quiet',
          ],
          finishedCodes: [1], // wordlist exhausted, hash not cracked
        });
      })
    );
  }

  // sec_john
  log('john');
  if (available.get('john')) {
    server.registerTool(
      'sec_john',
      {
        description: 'Attempt offline hash cracking with John the Ripper (no live brute-force)',
        inputSchema: {
          hashfile: z.string().describe('Path to file containing hashes to crack'),
          wordlist: z
            .string()
            .optional()
            .describe('Path to wordlist file (omit for default rules)'),
        },
      },
      wrapToolHandler('sec_john', middleware, async (args) => {
        const johnArgs = [positional('hashfile', args.hashfile)];
        if (args.wordlist) johnArgs.push(`--wordlist=${args.wordlist}`);
        return runScan(config, { bin: 'john', target: '(offline)', args: johnArgs });
      })
    );
  }

  // sec_theharvester
  log('theHarvester');
  if (available.get('theHarvester')) {
    server.registerTool(
      'sec_theharvester',
      {
        description:
          'Run theHarvester OSINT tool to collect emails, subdomains, and hosts for a domain',
        inputSchema: {
          domain: z.string().describe('Target domain for OSINT collection'),
          sources: z
            .string()
            .optional()
            .default('google,bing,dnsdumpster')
            .describe('Comma-separated data sources'),
        },
      },
      wrapToolHandler('sec_theharvester', middleware, async (args) => {
        return runScan(config, {
          bin: 'theHarvester',
          target: args.domain,
          args: ['-d', args.domain, '-b', args.sources ?? 'google,bing,dnsdumpster'],
        });
      })
    );
  }

  // sec_dig
  log('dig');
  if (available.get('dig')) {
    server.registerTool(
      'sec_dig',
      {
        description: 'DNS lookup using dig',
        inputSchema: {
          domain: z.string().describe('Domain or hostname to query'),
          type: z
            .string()
            .optional()
            .default('A')
            .describe('DNS record type, e.g. A, AAAA, MX, TXT, NS, CNAME'),
        },
      },
      wrapToolHandler('sec_dig', middleware, async (args) => {
        // dig takes "@server" and "+option" in any position.
        for (const value of [args.domain, args.type ?? 'A']) {
          if (/^[-@+]/.test(value)) return errorResponse(`Invalid dig argument: "${value}"`);
        }
        return runScan(config, {
          bin: 'dig',
          target: args.domain,
          args: [args.domain, args.type ?? 'A', '+short'],
        });
      })
    );
  }

  // sec_whois
  log('whois');
  if (available.get('whois')) {
    server.registerTool(
      'sec_whois',
      {
        description: 'WHOIS lookup for a domain or IP',
        inputSchema: {
          domain: z.string().describe('Domain name or IP address to query'),
        },
      },
      wrapToolHandler('sec_whois', middleware, async (args) => {
        return runScan(config, {
          bin: 'whois',
          target: args.domain,
          args: [positional('domain', args.domain)],
        });
      })
    );
  }

  // sec_shodan (API-based, no binary required)
  if (config.shodanApiKey) {
    server.registerTool(
      'sec_shodan',
      {
        description: 'Look up a host on Shodan (requires SHODAN_API_KEY)',
        inputSchema: {
          ip: z.string().describe('IP address to look up on Shodan'),
        },
      },
      wrapToolHandler('sec_shodan', middleware, async (args) => {
        const apiKey = config.shodanApiKey;
        if (!apiKey) {
          return errorResponse('Shodan lookup requires SHODAN_API_KEY to be configured.');
        }
        const url = `https://api.shodan.io/shodan/host/${encodeURIComponent(args.ip)}?key=${apiKey}`;
        const res = await fetch(url, { signal: AbortSignal.timeout(SHODAN_TIMEOUT) });
        const body = await res.text();
        if (!res.ok) return errorResponse(`Shodan answered HTTP ${res.status}: ${body}`);
        const text = formatSecResult(
          'shodan',
          args.ip,
          `GET ${url.replace(apiKey, '[REDACTED]')}`,
          body,
          ''
        );
        return textResponse(text);
      })
    );
    // eslint-disable-next-line no-console
    console.error('[security-tools] shodan: available (API key configured)');
  } else {
    // eslint-disable-next-line no-console
    console.error('[security-tools] shodan: skipped (SHODAN_API_KEY not set)');
  }

  // sec_hydra (requires allowBruteForce=true in addition to exposeSecurityTools)
  log('hydra');
  if (available.get('hydra')) {
    server.registerTool(
      'sec_hydra',
      {
        description:
          'Credential brute-force against an authorized target service (requires MCP_ALLOW_BRUTE_FORCE=true)',
        inputSchema: {
          target: z.string().describe('IP address or hostname'),
          port: z.number().int().min(1).max(65535).optional().describe('Service port'),
          service: z
            .enum([
              'ssh',
              'ftp',
              'telnet',
              'http-get',
              'http-post-form',
              'mysql',
              'postgres',
              'rdp',
              'smb',
              'smtp',
            ])
            .describe('Protocol/service to attack'),
          userlist: z.string().describe('Path to username list file'),
          passlist: z.string().describe('Path to password list file'),
          maxThreads: z
            .number()
            .int()
            .min(1)
            .max(16)
            .default(4)
            .describe('Parallel threads (capped at 16)'),
        },
      },
      wrapToolHandler('sec_hydra', middleware, async (args) => {
        if (!config.allowBruteForce) {
          return errorResponse(
            'sec_hydra requires MCP_ALLOW_BRUTE_FORCE=true. This is a separate opt-in beyond MCP_EXPOSE_SECURITY_TOOLS.'
          );
        }
        const target = hostTarget(args.target, config);
        // Core's direct tool-call route does not apply the input schema, and
        // this value stands in front of the host.
        if (!/^[a-z-]+$/.test(args.service)) {
          return errorResponse(`Invalid service: "${args.service}"`);
        }
        const hydraArgs = [
          '-L',
          args.userlist,
          '-P',
          args.passlist,
          '-t',
          String(args.maxThreads ?? 4),
        ];
        if (args.port) hydraArgs.push('-s', String(args.port));
        hydraArgs.push(`${args.service}://${isIP(target) === 6 ? `[${target}]` : target}`);
        return runScan(config, { bin: 'hydra', target, args: hydraArgs, parse: parseHydraOutput });
      })
    );
  }
}
