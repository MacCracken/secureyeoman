// @vitest-environment jsdom
/** The bell against the answers of crates/sy-core/src/routes/notifications.rs. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { NotificationBell } from './NotificationBell';
import { NotificationSettings } from './NotificationSettings';
import { mockServer, reply } from '../test/mock-server';
import type { WebSocketMessage } from '../types';

const socket = vi.hoisted(() => ({
  subscribe: vi.fn(),
  deliver: (_message: unknown) => {
    // Set by the hook below
  },
}));

vi.mock('../hooks/useWebSocket', async () => {
  const { useState } = await import('react');
  return {
    useWebSocket: () => {
      const [lastMessage, setLastMessage] = useState<WebSocketMessage | null>(null);
      socket.deliver = setLastMessage as (message: unknown) => void;
      return { connected: true, reconnecting: false, lastMessage, subscribe: socket.subscribe };
    },
  };
});

const row = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  type: 'heartbeat_alert',
  title: `Title ${id}`,
  body: `Body ${id}`,
  level: 'warn',
  source: null,
  metadata: null,
  readAt: null,
  createdAt: Date.now() - 1000,
  ...over,
});

/** A core that stores `rows` and removes and marks them. */
function store(...rows: ReturnType<typeof row>[]) {
  const server = mockServer({
    'GET /notifications': () => ({
      notifications: rows,
      total: rows.length,
      unreadCount: rows.filter((r) => r.readAt === null).length,
    }),
  });
  for (const r of [...rows]) {
    server.routes[`DELETE /notifications/${r.id}`] = () => {
      rows.splice(rows.indexOf(r), 1);
      return { ok: true };
    };
    server.routes[`POST /notifications/${r.id}/read`] = () => {
      r.readAt = Date.now() as never;
      return { ok: true };
    };
  }
  return server;
}

function renderBell() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <NotificationBell />
      <NotificationSettings />
    </QueryClientProvider>
  );
  return userEvent.setup();
}

const bell = () => screen.getByRole('button', { name: 'Notifications' });

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('NotificationBell with the server', () => {
  it('shows the stored notifications without waiting for the WebSocket', async () => {
    const server = store(row('a'), row('b', { readAt: 5 }));
    const user = renderBell();
    await waitFor(() => {
      expect(bell()).toHaveTextContent('1');
    });
    await user.click(bell());
    expect(screen.getByText('Title a')).toBeInTheDocument();
    expect(screen.getByText('Body b')).toBeInTheDocument();
    expect(server.to('GET /notifications')[0].query.get('limit')).toBe('50');
  });

  it('subscribes to every channel it handles', () => {
    store();
    renderBell();
    expect(socket.subscribe).toHaveBeenCalledWith(['notifications', 'tasks', 'security']);
  });

  it('does not show a failed request as an empty list', async () => {
    mockServer({ 'GET /notifications': reply(503, { error: 'Database not available' }) });
    const user = renderBell();
    await user.click(bell());
    expect(
      await screen.findByText('Could not load the notifications: Database not available')
    ).toBeInTheDocument();
    expect(screen.queryByText('No notifications')).not.toBeInTheDocument();
  });

  it('removes a dismissed notification from the server', async () => {
    const server = store(row('a'), row('b'));
    const user = renderBell();
    await user.click(bell());
    await user.click(await screen.findByLabelText('Dismiss: Title a'));
    await waitFor(() => {
      expect(screen.queryByText('Title a')).not.toBeInTheDocument();
    });
    expect(screen.getByText('Title b')).toBeInTheDocument();
    expect(server.to('DELETE /notifications/a')).toHaveLength(1);
  });

  it('keeps a notification that could not be removed and says why', async () => {
    const server = store(row('a'));
    server.routes['DELETE /notifications/a'] = reply(500, { error: 'Internal server error' });
    const user = renderBell();
    await user.click(bell());
    await user.click(await screen.findByLabelText('Dismiss: Title a'));
    expect(await screen.findByText('Could not remove: Internal server error')).toBeInTheDocument();
    expect(screen.getByText('Title a')).toBeInTheDocument();
  });

  it('clears them all on the server', async () => {
    const server = store(row('a'), row('b'));
    const user = renderBell();
    await user.click(bell());
    await screen.findByText('Title a');
    await user.click(screen.getByLabelText('Clear all notifications'));
    expect(await screen.findByText('No notifications')).toBeInTheDocument();
    expect(server.to('DELETE /notifications/a')).toHaveLength(1);
    expect(server.to('DELETE /notifications/b')).toHaveLength(1);
  });
});

describe('NotificationBell and the settings', () => {
  it('leaves out a kind that is switched off, at once', async () => {
    store(row('a', { type: 'security' }), row('b'));
    const user = renderBell();
    await user.click(bell());
    await screen.findByText('Title a');
    await user.click(screen.getByRole('checkbox', { name: 'Security events' }));
    await user.click(bell());
    expect(screen.queryByText('Title a')).not.toBeInTheDocument();
    expect(screen.getByText('Title b')).toBeInTheDocument();
  });

  it('shows a rate limit event only when that kind is switched on', async () => {
    store();
    const user = renderBell();
    act(() => {
      socket.deliver({
        type: 'update',
        channel: 'security',
        payload: { type: 'rate_limit', message: 'Too many logins' },
        timestamp: Date.now(),
      });
    });
    await user.click(bell());
    expect(await screen.findByText('No notifications')).toBeInTheDocument();
    await user.click(screen.getByRole('checkbox', { name: 'Rate limit hits' }));
    await user.click(bell());
    expect(screen.getByText('Too many logins')).toBeInTheDocument();
  });

  it('shows nothing when notifications are switched off', async () => {
    store(row('a'));
    const user = renderBell();
    await waitFor(() => {
      expect(bell()).toHaveTextContent('1');
    });
    await user.click(screen.getByLabelText('Toggle notifications'));
    expect(bell()).toHaveTextContent('');
    await user.click(bell());
    expect(screen.getByText('Notifications are switched off in Settings')).toBeInTheDocument();
  });

  it('plays the sound for what arrives, not for what was there', async () => {
    const played = vi.fn();
    vi.stubGlobal(
      'AudioContext',
      class {
        currentTime = 0;
        destination = {};
        createGain = () => ({ gain: { value: 0 }, connect: vi.fn() });
        createOscillator = () => ({
          connect: (node: unknown) => node,
          start: played,
          stop: vi.fn(),
        });
      }
    );
    localStorage.setItem('friday_notification_prefs', JSON.stringify({ sound: true }));
    store(row('a'));
    renderBell();
    await waitFor(() => {
      expect(bell()).toHaveTextContent('1');
    });
    expect(played).not.toHaveBeenCalled();
    act(() => {
      socket.deliver({
        type: 'update',
        channel: 'tasks',
        payload: { status: 'failed', name: 'Nightly scan' },
        timestamp: Date.now(),
      });
    });
    await waitFor(() => {
      expect(played).toHaveBeenCalledTimes(1);
    });
  });
});
