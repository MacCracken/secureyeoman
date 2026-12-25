import Fastify from 'fastify';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { GuardrailFilterResult } from '@secureyeoman/shared';
import { gatewayError, runCommand, servedBy, type Answer } from '../__tests__/run-command.js';
import { GuardrailPipeline } from '../../security/guardrail-pipeline.js';
import { registerGuardrailPipelineRoutes } from '../../security/guardrail-pipeline-routes.js';
import { guardrailCommand } from './guardrail.js';

const PII = 'builtin:pii/ssn';

/** Finds the word in the text; "block" also stops the text. */
function filter(id: string, word: string, action: 'block' | 'warn') {
  const hook = async (text: string): Promise<GuardrailFilterResult> => {
    const found = text.includes(word);
    return {
      passed: !(found && action === 'block'),
      text,
      findings: found ? [{ filterId: id, type: 'word', action, detail: `${word} detected` }] : [],
    };
  };
  return { id, name: `Filter ${id}`, priority: 100, enabled: true, onInput: hook };
}

let pipeline: GuardrailPipeline;
let server: Answer;
async function start(enabled = true): Promise<void> {
  pipeline = new GuardrailPipeline(
    {
      enabled,
      dryRun: false,
      metricsEnabled: true,
      customFilterDir: 'guardrails',
      autoLoadCustomFilters: false,
      disabledFilters: [],
    },
    { auditRecord: vi.fn() }
  );
  pipeline.registerFilter(filter(PII, 'SSN', 'block'));
  pipeline.registerFilter({ ...filter('custom:tone', 'rude', 'warn'), priority: 200 });
  const app = Fastify();
  registerGuardrailPipelineRoutes(app, { pipeline });
  await app.ready();
  server = servedBy(app);
}
beforeEach(() => start());

const guardrail = (...argv: string[]) => runCommand(guardrailCommand, argv, server);

/** One call of every subcommand. */
const CALLS = [['filters'], ['toggle', PII], ['metrics'], ['reset-metrics'], ['test', 'hello']];

describe('guardrail', () => {
  it.each(['-h', '--help'])('shows help with %s', async (flag) => {
    const { code, out } = await guardrail(flag);
    expect(code).toBe(0);
    expect(out).toContain('toggle <filterId>');
  });

  it.each([[[]], [['unknown']]])('refuses the subcommand of %j', async (argv: string[]) => {
    const { code, err } = await guardrail(...argv);
    expect(code).toBe(1);
    expect(err).toContain('Unknown subcommand');
  });

  it.each(CALLS)('sends the token and prints the answer as JSON: %s', async (...argv) => {
    const { code, out, requests } = await guardrail(...argv, '--token', 'jwt', '--json');
    expect(code).toBe(0);
    for (const { headers } of requests) expect(headers.Authorization).toBe('Bearer jwt');
    expect(() => JSON.parse(out)).not.toThrow();
  });

  it.each(CALLS)('prints why the server refused: %s', async (...argv) => {
    const { code, err } = await runCommand(guardrailCommand, argv, () =>
      gatewayError(403, 'Forbidden', 'Role viewer may not do this')
    );
    expect(code).toBe(1);
    expect(err).toContain('Role viewer may not do this (HTTP 403)');
  });

  it('lists the filters', async () => {
    pipeline.getFilter(PII)!.enabled = false;
    const { out } = await guardrail('filters');
    expect(out).toContain('Guardrail Filters (2)');
    expect(out).toContain(`${PII}  Filter ${PII}  disabled  priority=100`);
    expect(out).toContain('custom:tone  Filter custom:tone  enabled  priority=200');
  });

  it('says that there are no filters', async () => {
    pipeline.dispose();
    expect((await guardrail('filters')).out).toContain('No guardrail filters registered');
  });

  it('switches a filter off, and on again', async () => {
    const off = await guardrail('toggle', PII);
    expect(off.code).toBe(0);
    expect(off.requests.at(-1)).toMatchObject({ method: 'PUT', body: { enabled: false } });
    expect(off.out).toContain('is now disabled');
    expect(pipeline.getFilter(PII)!.enabled).toBe(false);

    const on = await guardrail('toggle', PII);
    expect(on.out).toContain('is now enabled');
    expect(pipeline.getFilter(PII)!.enabled).toBe(true);
  });

  it('says that a filter does not exist', async () => {
    const { code, err } = await guardrail('toggle', 'nope');
    expect(code).toBe(1);
    expect(err).toContain('Filter not found: nope');
  });

  it('adds up the metrics', async () => {
    await guardrail('test', 'my SSN');
    await guardrail('test', 'hello');
    const { out } = await guardrail('metrics');
    expect(out).toMatch(/Total Executions: +4\n/);
    expect(out).toMatch(/Total Blocked: +1\n/);
    expect(out).toContain(`${PII}  exec=2  blocked=1  findings=1  errors=0`);
  });

  it('shows metrics before the first run', async () => {
    const { code, out } = await guardrail('metrics');
    expect(code).toBe(0);
    expect(out).toMatch(/Total Executions: +0\n/);
    expect(out).not.toContain('By Filter');
  });

  it('resets the metrics', async () => {
    await guardrail('test', 'hello');
    const { code, out } = await guardrail('reset-metrics');
    expect(code).toBe(0);
    expect(out).toContain('reset successfully');
    expect(pipeline.metrics.getSnapshot().filters).toEqual([]);
  });

  it('says that a reset needs a license', async () => {
    const { code, err } = await runCommand(guardrailCommand, ['reset-metrics'], () =>
      Response.json({ error: 'x', feature: 'compliance_governance' }, { status: 402 })
    );
    expect(code).toBe(1);
    expect(err).toContain('requires an Enterprise license (feature: compliance_governance)');
  });

  it('tests a text', async () => {
    const { code, out, requests } = await guardrail('test', 'hello world');
    expect(code).toBe(0);
    expect(requests[0]!.body).toEqual({ text: 'hello world', direction: 'input' });
    expect(out).toMatch(/Verdict: +pass/);
    expect(out).toMatch(/Filters: +2/);
  });

  it('shows what would be blocked, though the dry run passes', async () => {
    const { out } = await guardrail('test', 'my SSN, and a rude word');
    expect(out).toMatch(/Verdict: +block/);
    expect(out).toContain(`[${PII}] block: SSN detected`);
    expect(out).toContain('[custom:tone] warn: rude detected');
    expect((await guardrail('test', 'rude')).out).toMatch(/Verdict: +findings, not blocked/);
  });

  it('says that no filter ran', async () => {
    const output = await guardrail('test', 'my SSN', '--direction', 'output');
    expect(output.requests[0]!.body).toMatchObject({ direction: 'output' });
    expect(output.err).toContain('no filter that ran');

    await start(false);
    expect((await guardrail('test', 'my SSN')).err).toContain('security.guardrailPipeline.enabled');
  });

  it.each([['toggle'], ['test'], ['test', 'hello', '-d', 'sideways']])(
    'refuses incomplete arguments: %s %s %s %s',
    async (...argv) => {
      const { code, err, requests } = await guardrail(...argv.filter(Boolean));
      expect(code).toBe(1);
      expect(err).toContain('Usage: secureyeoman guardrail');
      expect(requests).toEqual([]);
    }
  );

  it('reports a server that is not there', async () => {
    const { code, err } = await runCommand(guardrailCommand, ['filters'], () => {
      throw new Error('Network error');
    });
    expect(code).toBe(1);
    expect(err).toContain('Network error');
  });
});
