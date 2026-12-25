import Fastify from 'fastify';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { gatewayError, runCommand, servedBy, type Answer } from '../__tests__/run-command.js';
import { registerDlpRoutes, type DlpRouteDeps } from '../../security/dlp/dlp-routes.js';
import { WatermarkEngine } from '../../security/dlp/watermark-engine.js';
import { dlpCommand } from './dlp.js';

vi.mock('node:fs', async (importOriginal) => {
  const mod = await importOriginal<typeof import('node:fs')>();
  return {
    ...mod,
    readFileSync: vi.fn().mockReturnValue('test sensitive content'),
  };
});

import { readFileSync } from 'node:fs';

const classificationStore = {
  list: vi.fn(async () => ({
    records: [
      { id: 'c1', contentId: 'msg-1', contentType: 'message', classificationLevel: 'restricted' },
      { id: 'c2', contentId: 'doc-1', contentType: 'document', classificationLevel: 'public' },
    ],
    total: 480,
  })),
};
const dlpManager = {
  scanOutbound: vi.fn(async () => ({
    allowed: false,
    action: 'blocked',
    policyId: 'pol-1',
    policyName: 'PII Protection',
    findings: [{ type: 'pii_type', description: "PII of type 'ssn' found", severity: 'high' }],
    classificationLevel: 'confidential',
  })),
};
const dlpPolicyStore = {
  list: vi.fn(async () => ({
    policies: [
      { id: 'pol-1', name: 'PII Protection', enabled: true, action: 'block' },
      { id: 'pol-2', name: 'Cards', enabled: false, action: 'warn' },
    ],
    total: 2,
  })),
};
const spike = { hour: '2026-01-02T03:00', volume: 90, mean: 12.5, stddev: 9, zScore: 8.6 };
const egressMonitor = {
  getStats: vi.fn(async (from: number, to: number) => ({
    totalEvents: 1000,
    byDestination: { slack: 900, email: 100 },
    byAction: { allowed: 951, blocked: 42, warned: 7 },
    byClassification: { internal: 1000 },
    period: { from, to },
  })),
  getAnomalies: vi.fn(async () => [
    { ...spike, type: 'volume_spike' },
    { ...spike, type: 'new_destination', volume: 1 },
  ]),
};

let server: Answer;
beforeEach(async () => {
  vi.clearAllMocks();
  const app = Fastify();
  registerDlpRoutes(app, {
    classificationEngine: {},
    classificationStore,
    dlpManager,
    dlpPolicyStore,
    egressMonitor,
    watermarkEngine: new WatermarkEngine(),
    watermarkStore: {},
  } as unknown as DlpRouteDeps);
  await app.ready();
  server = servedBy(app);
});

const dlp = (...argv: string[]) => runCommand(dlpCommand, argv, server);

/** One call of every subcommand. */
const CALLS = [
  ['classifications'],
  ['scan', '/tmp/test.txt'],
  ['policies'],
  ['egress'],
  ['anomalies'],
  ['watermark', '/tmp/test.txt'],
];

describe('dlp', () => {
  it.each(['-h', '--help'])('shows help with %s', async (flag) => {
    const { code, out } = await dlp(flag);
    expect(code).toBe(0);
    expect(out).toContain('--destination');
  });

  it.each([[[]], [['unknown']]])('refuses the subcommand of %j', async (argv: string[]) => {
    const { code, err } = await dlp(...argv);
    expect(code).toBe(1);
    expect(err).toContain('Unknown subcommand');
  });

  it.each(CALLS)('sends the token and prints the answer as JSON: %s', async (...argv) => {
    const { code, out, requests } = await dlp(...argv, '--token', 'jwt', '--json');
    expect(code).toBe(0);
    expect(requests[0]!.headers.Authorization).toBe('Bearer jwt');
    expect(() => JSON.parse(out)).not.toThrow();
  });

  it.each(CALLS)('prints why the server refused: %s', async (...argv) => {
    const { code, err } = await runCommand(dlpCommand, argv, () =>
      gatewayError(500, 'Internal Server Error', 'relation dlp.policies does not exist')
    );
    expect(code).toBe(1);
    expect(err).toContain('relation dlp.policies does not exist (HTTP 500)');
  });

  it('lists the classified content, and says that there is more', async () => {
    const { out } = await dlp('classifications');
    expect(out).toContain('Content Classifications (2 of 480)');
    expect(out).toContain('restricted  message  msg-1');
    expect(out).toContain('public  document  doc-1');
    expect(classificationStore.list).toHaveBeenCalledWith(expect.objectContaining({ limit: 100 }));
  });

  it('scans a file for the API destination', async () => {
    const { code, out, requests } = await dlp('scan', '/tmp/test.txt');
    expect(code).toBe(0);
    expect(requests[0]!.body).toEqual({ content: 'test sensitive content', destination: 'api' });
    expect(out).toMatch(/Level: +confidential/);
    expect(out).toMatch(/Blocked: +yes/);
    expect(out).toMatch(/Policy: +PII Protection/);
    expect(out).toContain("PII of type 'ssn' found");
  });

  it('warns that a file which is no text can hide something', async () => {
    expect((await dlp('scan', '/tmp/test.txt')).err).toBe('');
    vi.mocked(readFileSync).mockReturnValueOnce(
      Buffer.from('%PDF-1.7\n%\xe2\xe3', 'latin1').toString()
    );
    const { code, out, err } = await dlp('scan', '/tmp/report.pdf', '--json');
    expect(code).toBe(0);
    expect(err).toContain('not plain text');
    expect(() => JSON.parse(out)).not.toThrow();
  });

  it('scans a file for another destination', async () => {
    const { requests } = await dlp('scan', '--destination', 'email', '/tmp/test.txt');
    expect(requests[0]!.body).toMatchObject({ destination: 'email' });
  });

  it('lists the policies', async () => {
    const { out } = await dlp('policies');
    expect(out).toContain('DLP Policies (2)');
    expect(out).toContain('pol-1  PII Protection  block  enabled');
    expect(out).toContain('pol-2  Cards  warn  disabled');
    expect(dlpPolicyStore.list).toHaveBeenCalledWith(expect.objectContaining({ limit: 200 }));
  });

  it('shows the egress statistics', async () => {
    const { out } = await dlp('egress');
    expect(out).toMatch(/Total Events: +1000\n/);
    expect(out).toMatch(/Blocked: +42\n/);
    expect(out).toMatch(/Allowed: +951\n/);
    expect(out).toContain('To slack: 900');
  });

  it('shows the anomalies', async () => {
    const { out } = await dlp('anomalies');
    expect(out).toContain('Detected Anomalies (2)');
    expect(out).toContain('2026-01-02T03:00  volume_spike: 90 events, 12.5 on average');
    expect(out).toContain('2026-01-02T03:00  new_destination\n');
  });

  it('finds a watermark', async () => {
    expect((await dlp('watermark', '/tmp/test.txt')).out).toMatch(/Detected: +no/);

    const payload = { tenantId: 'default', userId: 'u', contentId: 'c', timestamp: 1 };
    const marked = new WatermarkEngine().embed('some text', payload);
    vi.mocked(readFileSync).mockReturnValueOnce(marked);
    const { code, out, requests } = await dlp('watermark', '/tmp/test.txt');
    expect(code).toBe(0);
    expect(requests[0]!.body).toEqual({ text: marked });
    expect(out).toMatch(/Detected: +yes/);
  });

  it.each(['scan', 'watermark'])('asks for the file of %s', async (sub) => {
    const { code, err, requests } = await dlp(sub);
    expect(code).toBe(1);
    expect(err).toContain(`Usage: secureyeoman dlp ${sub}`);
    expect(requests).toEqual([]);
  });

  it('says that a file cannot be read', async () => {
    vi.mocked(readFileSync).mockImplementationOnce(() => {
      throw new Error('ENOENT');
    });
    const { code, err } = await dlp('scan', '/tmp/none');
    expect(code).toBe(1);
    expect(err).toContain('Failed to read file: /tmp/none');
  });

  it('reports a server that is not there', async () => {
    const { code, err } = await runCommand(dlpCommand, ['policies'], () => {
      throw new Error('Network error');
    });
    expect(code).toBe(1);
    expect(err).toContain('Network error');
  });
});
