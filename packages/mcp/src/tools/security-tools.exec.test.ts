/**
 * Security tools against stub programs that are really executed: what reaches
 * a tool's command line, and how the way it ended is reported.
 */

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { McpServiceConfig } from '@secureyeoman/shared';

// The real limit is two minutes.
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFile: (cmd: string, args: string[], options: object, callback: never) =>
      actual.execFile(cmd, args, { ...options, timeout: 700 }, callback),
  };
});

import { registerSecurityTools } from './security-tools.js';

type Handler = (args: Record<string, unknown>) => Promise<{
  content: { text: string }[];
  isError?: boolean;
}>;

const BINS =
  'nmap gobuster ffuf sqlmap nikto nuclei whatweb wpscan hashcat john theHarvester dig whois hydra';

let dir: string;
let argvFile: string;
const originalPath = process.env.PATH;

/** Install a stub that records its arguments, one per line, and then runs `body`. */
function stub(bin: string, body = 'echo done'): void {
  writeFileSync(join(dir, bin), `#!/bin/sh\nprintf '%s\\n' "$@" > '${argvFile}'\n${body}\n`);
  chmodSync(join(dir, bin), 0o755);
}

function argv(): string[] {
  try {
    return readFileSync(argvFile, 'utf8').split('\n').slice(0, -1);
  } catch {
    return [];
  }
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'sec-tools-'));
  argvFile = join(dir, 'argv');
  process.env.PATH = `${dir}:${originalPath}`;
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterAll(() => {
  process.env.PATH = originalPath;
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

beforeEach(() => {
  for (const bin of BINS.split(' ')) stub(bin);
});

async function register(overrides: Partial<McpServiceConfig> = {}): Promise<Map<string, Handler>> {
  const tools = new Map<string, Handler>();
  await registerSecurityTools(
    { registerTool: (name: string, _: unknown, h: Handler) => tools.set(name, h) } as never,
    {
      exposeSecurityTools: true,
      securityToolsMode: 'native',
      securityToolsContainer: 'toolkit',
      allowedTargets: ['10.10.10.0/24', 'example.com'],
      allowBruteForce: false,
      ...overrides,
    } as McpServiceConfig,
    {
      rateLimiter: { check: () => ({ allowed: true }) },
      inputValidator: { validate: () => ({ blocked: false }) },
      auditLogger: { wrap: (_n: string, _a: unknown, fn: () => unknown) => fn() },
      secretRedactor: { redact: (v: unknown) => v },
    } as never
  );
  rmSync(argvFile, { force: true });
  return tools;
}

function envelope(text: string): Record<string, unknown> {
  return JSON.parse(text.split('---JSON---\n')[1]!) as Record<string, unknown>;
}

describe('nmap arguments', () => {
  it.each([
    ['another host', '8.8.8.8'],
    ['a host after a switch', '-sV 8.8.8.8'],
    ['a host after a value', '-p 80 8.8.8.8'],
    ['a host in a value', '--top-ports 8.8.8.8'],
    ['a target list', '-iL /etc/hosts'],
    ['an attached target list', '-iL/etc/hosts'],
    ['random targets', '-iR 5'],
    ['an output file', '-oN /tmp/out'],
    ['an output file, long form', '-oA=/tmp/out'],
    ['a script path', '--script=/tmp/evil.nse'],
    ['a relative script path', '--script ../evil'],
    ['a script file name', '--script evil.nse'],
    ['every script', '--script all'],
    ['broadcast scripts', '--script broadcast-dhcp-discover'],
    ['script arguments', '--script-args newtargets'],
    ['a zombie host', '-sI 8.8.8.8'],
    ['a decoy', '-D 8.8.8.8'],
    ['a bounce host', '-b 8.8.8.8'],
    ['a proxy', '--proxies http://8.8.8.8:80'],
    ['a DNS server', '--dns-servers 8.8.8.8'],
    ['an end-of-options marker', '-- 8.8.8.8'],
    ['an abbreviated option', '--scrip=/tmp/evil.nse'],
    ['a value that is missing', '-p'],
  ])('refuses %s', async (_what, flags) => {
    const tools = await register();
    const result = await tools.get('sec_nmap')!({ target: '10.10.10.5', flags });
    expect(result.isError).toBe(true);
    expect(argv()).toEqual([]);
  });

  it('passes the usual flags on, with the target last', async () => {
    const tools = await register();
    const result = await tools.get('sec_nmap')!({
      target: '10.10.10.5',
      ports: '22, 80,U:53',
      flags:
        '-sS -sV -sC -T4 -Pn -O --open --top-ports=100 --max-rate 500 --script vuln,http-title',
    });
    expect(result.isError).toBeUndefined();
    expect(argv().join(' ')).toBe(
      '-v -oX - -p 22,80,U:53 -sS -sV -sC -T4 -Pn -O --open --top-ports 100 ' +
        '--max-rate 500 --script vuln,http-title 10.10.10.5'
    );
  });

  it('refuses a second target in the port list', async () => {
    const tools = await register();
    const result = await tools.get('sec_nmap')!({ target: '10.10.10.5', ports: '80 8.8.8.8' });
    expect(result.isError).toBe(true);
    expect(argv()).toEqual([]);
  });

  it('asks for the brute-force switch before it runs brute-force scripts', async () => {
    const args = { target: '10.10.10.5', flags: '--script ssh-brute' };
    const refused = await (await register()).get('sec_nmap')!(args);
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toContain('MCP_ALLOW_BRUTE_FORCE');

    const allowed = await (await register({ allowBruteForce: true })).get('sec_nmap')!(args);
    expect(allowed.isError).toBeUndefined();
  });

  it.each([
    ['10.10.10.0/24', true],
    ['10.10.10.128/25', true],
    ['10.10.0.0/16', false],
    ['10.10.10.0/8', false],
    ['010.10.10.5', false],
    ['10.10.10.5,8.8.8.8', false],
    ['10.10.10.5 8.8.8.8', false],
    ['www.example.com', true],
    ['EXAMPLE.com', true],
    ['example.com/8', false],
    ['-iL/etc/hosts.example.com', false],
  ])('target %s allowed: %s', async (target, allowed) => {
    const tools = await register();
    const result = await tools.get('sec_nmap')!({ target });
    expect(result.isError ?? false).toBe(!allowed);
    expect(argv().at(-1)).toBe(allowed ? target : undefined);
  });
});

describe('web targets', () => {
  const web = [
    ['sec_gobuster', 'target', { mode: 'dir', wordlist: '/w' }],
    ['sec_ffuf', 'url', { wordlist: '/w' }],
    ['sec_sqlmap', 'url', { level: 1, risk: 1 }],
    ['sec_nikto', 'target', {}],
    ['sec_nuclei', 'target', {}],
    ['sec_whatweb', 'target', {}],
    ['sec_wpscan', 'target', {}],
  ] as const;

  it.each(web)('%s checks the host inside the URL', async (name, key, rest) => {
    const run = (await register()).get(name)!;
    for (const target of [
      'https://victim.com/x.example.com',
      'https://victim.com/?.example.com',
      'https://victim.com\\@example.com/',
      'https://example.com@victim.com/',
      'https://victim.com#.example.com',
      'victim.com/x.example.com',
      'file:///etc/hosts.example.com',
      '-h.example.com',
    ]) {
      const result = await run({ ...rest, [key]: target });
      expect(result.isError, target).toBe(true);
      expect(argv(), target).toEqual([]);
    }

    const result = await run({ ...rest, [key]: 'HTTPS://www.Example.com/a?b=1' });
    expect(result.isError, result.content[0]!.text).toBeUndefined();
    expect(argv()).toContain('https://www.example.com/a?b=1');
  });

  it('does not hand nuclei a list of targets', async () => {
    const tools = await register();
    await tools.get('sec_nuclei')!({ target: 'https://example.com/,https://victim.com/' });
    expect(argv()[1]).toBe('https://example.com/%2Chttps://victim.com/');
  });

  it('gives gobuster the bare domain in dns mode', async () => {
    stub('gobuster', "printf 'Found: admin.example.com\\nFound: mail.example.com\\n'");
    const tools = await register();
    const result = await tools.get('sec_gobuster')!({
      target: 'https://example.com/',
      mode: 'dns',
      wordlist: '/w',
    });
    expect(argv()).toEqual(['dns', '--domain', 'example.com', '-w', '/w', '-q']);
    expect(envelope(result.content[0]!.text)).toMatchObject({
      exit_code: 0,
      parsed: { found: ['admin.example.com', 'mail.example.com'] },
    });
  });

  it('does not let the wordlist choose the host for ffuf', async () => {
    const run = (await register()).get('sec_ffuf')!;
    for (const args of [
      { url: 'https://FUZZ.example.com/', wordlist: '/w' },
      { url: 'https://FUZZ@example.com/', wordlist: '/w' },
      { url: 'https://example.com/', wordlist: '/w:example' },
    ]) {
      expect((await run(args)).isError, args.url).toBe(true);
      expect(argv(), args.url).toEqual([]);
    }
    expect((await run({ url: 'https://example.com/FUZZ', wordlist: '/w' })).isError).toBe(
      undefined
    );
  });

  it('fuzzes the host once every target is allowed', async () => {
    const run = (await register({ allowedTargets: ['*'] })).get('sec_ffuf')!;
    const result = await run({ url: 'https://FUZZ.lab.example/', wordlist: '/w' });
    expect(result.isError, result.content[0]!.text).toBeUndefined();
    expect(argv()).toContain('https://FUZZ.lab.example/');
  });

  it.each([
    ['sec_whatweb', { target: 'example.com' }, '--follow-redirect=same-site'],
    ['sec_sqlmap', { url: 'example.com/?id=1', level: 1, risk: 1 }, '--ignore-redirects'],
    ['sec_nuclei', { target: 'example.com' }, '-follow-host-redirects'],
  ])('keeps %s from following a redirect out of the scope', async (name, args, option) => {
    await (await register()).get(name)!(args);
    expect(argv()).toContain(option);

    await (await register({ allowedTargets: ['*'] })).get(name)!(args);
    expect(argv().join(' ')).toContain('example.com');
    expect(argv()).not.toContain(option);
  });

  it('accepts one plain host for hydra, and no service that hides another', async () => {
    const run = (await register({ allowBruteForce: true })).get('sec_hydra')!;
    const lists = { userlist: '/u', passlist: '/p', maxThreads: 4 };
    for (const args of [
      { target: 'victim.com/x.example.com', service: 'ssh' },
      { target: 'example.com', service: 'ssh://victim.com/?' },
    ]) {
      expect((await run({ ...lists, ...args })).isError).toBe(true);
      expect(argv()).toEqual([]);
    }
    await run({ ...lists, target: '10.10.10.5', service: 'ssh' });
    expect(argv().at(-1)).toBe('ssh://10.10.10.5');
  });
});

describe('how a run ended', () => {
  const partial = `echo '<host><address addr="10.10.10.5" addrtype="ipv4"/></host>'`;

  it('reports a scan that was stopped at the limit as an error', async () => {
    stub('nmap', `${partial}; exec sleep 5`);
    const tools = await register();
    const result = await tools.get('sec_nmap')!({ target: '10.10.10.5' });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('incomplete');
    expect(envelope(result.content[0]!.text)).toMatchObject({ exit_code: null, timed_out: true });
  });

  it('also when the tool catches the signal and exits with 0', async () => {
    stub('nmap', `trap 'exit 0' TERM; ${partial}; sleep 2 & wait`);
    const tools = await register();
    const result = await tools.get('sec_nmap')!({ target: '10.10.10.5' });
    expect(result.isError).toBe(true);
    expect(envelope(result.content[0]!.text)).toMatchObject({ timed_out: true });
  });

  it('reports a failed run as an error with its exit code and output', async () => {
    stub('nmap', `echo '<nmaprun>'; echo 'requires root privileges' >&2; exit 1`);
    const tools = await register();
    const result = await tools.get('sec_nmap')!({ target: '10.10.10.5' });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('exit code 1');
    expect(result.content[0]!.text).toContain('requires root privileges');
    expect(envelope(result.content[0]!.text)).toMatchObject({ exit_code: 1, timed_out: false });
  });

  it('knows the exit codes that report a result', async () => {
    stub('wpscan', 'echo "1 vulnerability"; exit 5');
    const tools = await register();
    const result = await tools.get('sec_wpscan')!({ target: 'https://example.com/' });
    expect(result.isError).toBeUndefined();
    expect(envelope(result.content[0]!.text)).toMatchObject({ exit_code: 5 });
  });

  it('applies the limit inside the container in docker-exec mode', async () => {
    stub('docker');
    const tools = await register({ securityToolsMode: 'docker-exec' });
    stub('docker', `${partial}; exit 124`);
    const result = await tools.get('sec_nmap')!({ target: '10.10.10.5' });
    expect(argv().join(' ')).toBe('exec -i toolkit timeout -k 5 120 nmap -v -oX - 10.10.10.5');
    expect(result.isError).toBe(true);
    expect(envelope(result.content[0]!.text)).toMatchObject({ exit_code: 124, timed_out: true });
  });

  it('offers only the tools that are installed', async () => {
    stub('docker', 'case "$*" in *"which nmap"*) exit 0;; esac; echo "not found" >&2; exit 1');
    const tools = await register({ securityToolsMode: 'docker-exec' });
    expect([...tools.keys()]).toEqual(['sec_nmap']);
  });
});

describe('option injection into tools without a scope', () => {
  it.each([
    ['sec_dig', { domain: '@8.8.8.8', type: 'A' }],
    ['sec_dig', { domain: '-f/etc/passwd', type: 'A' }],
    ['sec_whois', { domain: '-hvictim.com' }],
    ['sec_john', { hashfile: '--config=/tmp/x' }],
    ['sec_hashcat', { mode: 0, hash: '--outfile=/tmp/x', wordlist: '/w' }],
  ])('%s refuses %o', async (name, args) => {
    const tools = await register();
    expect((await tools.get(name)!(args)).isError).toBe(true);
    expect(argv()).toEqual([]);
  });
});

describe('sec_shodan', () => {
  it('reports an HTTP error as an error, without the key', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{"error":"Invalid key"}', { status: 401 }))
    );
    try {
      const tools = await register({ shodanApiKey: 'the-key' });
      const result = await tools.get('sec_shodan')!({ ip: '10.10.10.5' });
      expect(result.isError).toBe(true);
      expect(result.content[0]!.text).toContain('401');
      expect(result.content[0]!.text).not.toContain('the-key');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
