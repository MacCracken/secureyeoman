// @vitest-environment jsdom
/** The ML tab against the answers of GET /security/ml/summary and /security/events. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen } from '@testing-library/react';
import { MLSecurityTab } from './SecurityMLTab';
import { mockServer, reply } from '../../test/mock-server';
import { renderWithQuery } from '../../test/render-with-query';

const summary = {
  enabled: false,
  period: '7d',
  riskScore: 10,
  riskLevel: 'low',
  detections: { anomaly: 1, injectionAttempt: 0, sandboxViolation: 0, secretAccess: 0, total: 1 },
  trend: [],
};
const noEvents = { events: [], total: 0, limit: 20, offset: 0 };

describe('ML security tab', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows no risk score when the summary cannot be loaded', async () => {
    mockServer({
      'GET /security/ml/summary': reply(503, { error: 'Database not available' }),
      'GET /security/events': noEvents,
    });
    renderWithQuery(<MLSecurityTab />);

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The ML security summary is not available: Database not available'
    );
    expect(screen.queryByText('Risk Score')).not.toBeInTheDocument();
    expect(screen.queryByText('low')).not.toBeInTheDocument();
    expect(screen.queryByText('No detection events in this period.')).not.toBeInTheDocument();
  });

  it('says that no detector runs instead of offering a switch the server refuses', async () => {
    mockServer({ 'GET /security/ml/summary': summary, 'GET /security/events': noEvents });
    renderWithQuery(<MLSecurityTab />);

    expect(await screen.findByText(/No anomaly detector is running/)).toBeInTheDocument();
    expect(screen.getByText('Risk Score').parentElement).toHaveTextContent('10');
    expect(screen.queryByRole('button', { name: /Enable/ })).not.toBeInTheDocument();
  });

  it('does not say there are no events when they cannot be loaded', async () => {
    mockServer({
      'GET /security/ml/summary': summary,
      'GET /security/events': reply(500, { error: 'Internal server error' }),
    });
    renderWithQuery(<MLSecurityTab />);

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The events could not be loaded: Internal server error'
    );
    expect(screen.queryByText(/No ML events found/)).not.toBeInTheDocument();
  });
});
