// @vitest-environment jsdom
/** The reports, the intent and the entity search of the client, with what sy-core answers. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  downloadRiskReport,
  exportAuditBackup,
  fetchActiveIntent,
  fetchDepartmentReport,
  fetchExecutiveReport,
  fetchRegisterReport,
  searchEntities,
} from './client';
import { mockServer, reply } from '../test/mock-server';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Risk reports', () => {
  const answer = (body: string) => {
    const fetch = vi.fn(async (_url: string) => new Response(body));
    vi.stubGlobal('fetch', fetch);
    return () => fetch.mock.calls[0][0];
  };

  it.each<[string, string, () => Promise<string>, string]>([
    [
      'the executive report as Markdown',
      '# Risk\n\nOne critical risk.',
      () => fetchExecutiveReport('md'),
      '/api/v1/risk/reports/executive?format=md',
    ],
    [
      'the register as CSV',
      'id,title\nr1,"Outage, again"\n',
      () => fetchRegisterReport({ format: 'csv', status: 'open' }),
      '/api/v1/risk/reports/register?format=csv&status=open',
    ],
    [
      'a department as HTML',
      '<!DOCTYPE html><h1>Ops</h1>',
      () => fetchDepartmentReport('d1', 'html'),
      '/api/v1/risk/reports/department/d1?format=html',
    ],
    [
      'an assessment as Markdown',
      '## Findings',
      () => downloadRiskReport('a1', 'markdown'),
      '/api/v1/risk/assessments/a1/report/markdown',
    ],
  ])('returns %s as the server wrote it', async (_, body, load, url) => {
    const requested = answer(body);
    expect(await load()).toBe(body);
    expect(requested()).toBe(url);
  });

  it('passes on why a report was refused', async () => {
    mockServer({
      'GET /risk/reports/executive': reply(400, {
        error: 'CSV format not supported for executive summary',
      }),
    });
    await expect(fetchExecutiveReport('csv')).rejects.toThrow('CSV format not supported');
  });
});

describe('fetchActiveIntent', () => {
  it('is null without an active intent, and fails when the request fails', async () => {
    const server = mockServer({
      'GET /intent/active': reply(404, { error: 'No active intent document' }),
    });
    expect(await fetchActiveIntent()).toBeNull();

    server.routes['GET /intent/active'] = reply(503, { error: 'Database not available' });
    await expect(fetchActiveIntent()).rejects.toThrow('Database not available');
  });
});

describe('searchEntities', () => {
  it('asks for every type unless one is given', async () => {
    const server = mockServer({ 'GET /analytics/entities': { results: [] } });
    await searchEntities('Ada');
    await searchEntities('Ada', 'person');
    expect(server.calls.map((call) => Object.fromEntries(call.query))).toEqual([
      { entity: 'Ada' },
      { entity: 'Ada', entityType: 'person' },
    ]);
  });
});

describe('exportAuditBackup', () => {
  it('passes on why the server exports nothing', async () => {
    mockServer({ 'GET /audit/export': reply(403, { error: 'Admin role required' }) });
    await expect(exportAuditBackup()).rejects.toThrow('Admin role required');
  });
});
