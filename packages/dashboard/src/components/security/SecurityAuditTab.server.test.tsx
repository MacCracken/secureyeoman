// @vitest-environment jsdom
/** The audit log against the answers of GET /audit and POST /audit/export. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AuditLogTab } from './SecurityAuditTab';
import { mockServer, reply } from '../../test/mock-server';
import { renderWithQuery } from '../../test/render-with-query';

const entry = {
  id: 'a1',
  event: 'auth_failure',
  level: 'warn',
  message: 'Wrong password',
  timestamp: 1764590400000,
  metadata: null,
};
const entries = { entries: [entry], total: 1, limit: 20, offset: 0 };
const tab = (
  <AuditLogTab reviewed={new Set()} onMarkReviewed={() => {}} onMarkAllReviewed={() => {}} />
);

/** Local midnight at the start of a day, and the last millisecond of a day. */
const DAY = {
  from: new Date(2026, 10, 3).getTime(),
  to: new Date(2026, 10, 6).getTime() - 1,
};

describe('Audit log', () => {
  beforeEach(() => {
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    URL.createObjectURL = () => 'blob:audit';
    URL.revokeObjectURL = () => {};
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function chooseDays(container: HTMLElement) {
    const [from, to] = Array.from(container.querySelectorAll('input[type="date"]'));
    fireEvent.change(from, { target: { value: '2026-11-03' } });
    fireEvent.change(to, { target: { value: '2026-11-05' } });
    await screen.findByText('Wrong password');
  }

  it('does not say the log is empty when it cannot be loaded', async () => {
    mockServer({ 'GET /audit': reply(503, { error: 'Database not available' }) });
    renderWithQuery(tab);

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The audit log could not be loaded: Database not available'
    );
    expect(screen.queryByText(/No audit entries/)).not.toBeInTheDocument();
  });

  it('includes the whole last day of the chosen range, in local time', async () => {
    const server = mockServer({ 'GET /audit': entries });
    const { container } = renderWithQuery(tab);
    await screen.findByText('Wrong password');
    await chooseDays(container);

    await waitFor(() => {
      const query = server.to('GET /audit').at(-1)!.query;
      expect(query.get('from')).toBe(String(DAY.from));
      expect(query.get('to')).toBe(String(DAY.to));
    });
  });

  it('exports what the filters show', async () => {
    const server = mockServer({ 'GET /audit': entries, 'POST /audit/export': 'id,event' });
    const { container } = renderWithQuery(tab);
    await screen.findByText('Wrong password');
    await chooseDays(container);
    await userEvent.selectOptions(screen.getByDisplayValue('All Levels'), 'Warning');
    await userEvent.selectOptions(screen.getByDisplayValue('All Events'), 'Auth Failure');
    await screen.findByText('Wrong password');
    await userEvent.click(screen.getByRole('button', { name: /Export/ }));
    await userEvent.click(screen.getByText(/^CSV/i));

    await waitFor(() => {
      expect(server.to('POST /audit/export')).toHaveLength(1);
    });
    expect(server.to('POST /audit/export')[0].body).toEqual({
      format: 'csv',
      ...DAY,
      level: ['warn'],
      event: ['auth_failure'],
    });
  });

  it('shows why an export failed', async () => {
    mockServer({
      'GET /audit': entries,
      'POST /audit/export': reply(503, { error: 'Database not available' }),
    });
    renderWithQuery(tab);
    await screen.findByText('Wrong password');
    await userEvent.click(screen.getByRole('button', { name: /Export/ }));
    await userEvent.click(screen.getByText(/^CSV/i));

    expect(await screen.findByRole('alert')).toHaveTextContent(/Database not available/);
  });
});
