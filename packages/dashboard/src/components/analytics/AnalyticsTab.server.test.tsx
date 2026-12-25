// @vitest-environment jsdom
/** The analytics tab against the answers of sy-core (routes/analytics.rs). */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import AnalyticsTab from './AnalyticsTab';
import { mockServer, reply } from '../../test/mock-server';
import { renderWithQuery } from '../../test/render-with-query';

const down = reply(503, { error: 'Database not available' });
const routes = {
  'GET /soul/personalities': {
    personalities: [{ id: 'p1', name: 'Yeo', isActive: true, isDefault: true }],
    total: 1,
  },
  'GET /analytics/sentiment/trend/p1': { trend: [] },
  'GET /analytics/engagement/p1': {
    personalityId: 'p1',
    periodDays: 30,
    avgConversationLength: 8.5,
    followUpRate: 0.6,
    abandonmentRate: 0.15,
    toolCallSuccessRate: null,
    totalConversations: 4,
  },
  'GET /analytics/phrases/p1': { phrases: [] },
  'GET /analytics/entities/top/p1': { entities: [] },
  'GET /analytics/entities': {
    results: [{ conversationId: 'c1', title: 'Ada and the engine', mentionCount: 3 }],
  },
  'GET /analytics/anomalies': { anomalies: [], total: 0 },
};

const tab = (name: string) => userEvent.click(screen.getByRole('button', { name }));

describe('Analytics', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('searches every entity type while All is chosen, and one type otherwise', async () => {
    const server = mockServer({ ...routes });
    renderWithQuery(<AnalyticsTab />);
    await tab('Entities');
    await userEvent.type(screen.getByPlaceholderText('Search entities...'), 'Ada');

    expect(await screen.findByText('Ada and the engine')).toBeInTheDocument();
    const search = () => server.to('GET /analytics/entities').at(-1)!.query;
    expect(Object.fromEntries(search())).toEqual({ entity: 'Ada' });

    await userEvent.click(screen.getByRole('button', { name: 'person' }));
    await vi.waitFor(() => {
      expect(Object.fromEntries(search())).toEqual({ entity: 'Ada', entityType: 'person' });
    });
  });

  it.each([
    ['Sentiment', 'GET /analytics/sentiment/trend/p1', 'No sentiment data available'],
    ['Engagement', 'GET /analytics/engagement/p1', 'Follow-up Rate'],
    ['Topics', 'GET /analytics/phrases/p1', 'No key phrases extracted yet'],
    ['Entities', 'GET /analytics/entities/top/p1', 'No entities found'],
    ['Anomalies', 'GET /analytics/anomalies', 'No anomalies detected'],
  ])('says that %s could not be loaded instead of showing none', async (name, route, empty) => {
    mockServer({ ...routes, [route]: down });
    renderWithQuery(<AnalyticsTab />);
    await tab(name);

    expect(await screen.findByRole('alert')).toHaveTextContent('Database not available');
    expect(screen.queryByText(empty)).not.toBeInTheDocument();
  });

  it('says that a failed search failed', async () => {
    mockServer({ ...routes, 'GET /analytics/entities': down });
    renderWithQuery(<AnalyticsTab />);
    await tab('Entities');
    await userEvent.type(screen.getByPlaceholderText('Search entities...'), 'Ada');

    expect(await screen.findByRole('alert')).toHaveTextContent('Database not available');
    expect(screen.queryByText('No results found')).not.toBeInTheDocument();
  });

  it('shows no success rate while no tool was called', async () => {
    mockServer({ ...routes });
    renderWithQuery(<AnalyticsTab />);
    await tab('Engagement');

    expect((await screen.findByText('Tool Call Success')).nextElementSibling).toHaveTextContent(
      'not available'
    );
  });
});
