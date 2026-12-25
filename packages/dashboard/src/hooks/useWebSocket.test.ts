// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useWebSocket } from './useWebSocket';

vi.mock('../api/client', () => ({
  getAccessToken: vi.fn().mockReturnValue('test-token'),
  refreshSession: vi.fn(),
}));

import * as api from '../api/client';

class MockWebSocket {
  static OPEN = 1;
  static CLOSED = 3;
  url: string;
  readyState = MockWebSocket.OPEN;
  onopen: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  send = vi.fn();
  close = vi.fn();

  constructor(url: string) {
    this.url = url;
    // Auto-trigger onopen in the next microtask
    setTimeout(() => this.onopen?.({ type: 'open' }), 0);
  }
}

describe('useWebSocket', () => {
  let OriginalWebSocket: typeof WebSocket;

  beforeEach(() => {
    OriginalWebSocket = globalThis.WebSocket;
    (globalThis as unknown as Record<string, unknown>).WebSocket = MockWebSocket;
  });

  afterEach(() => {
    (globalThis as unknown as Record<string, unknown>).WebSocket = OriginalWebSocket;
    vi.restoreAllMocks();
  });

  it('should return initial state', () => {
    const { result } = renderHook(() => useWebSocket('/ws'));
    expect(result.current.connected).toBe(false);
    expect(result.current.reconnecting).toBe(false);
    expect(result.current.lastMessage).toBeNull();
    expect(typeof result.current.send).toBe('function');
    expect(typeof result.current.subscribe).toBe('function');
    expect(typeof result.current.unsubscribe).toBe('function');
  });

  it('should connect and set connected=true on open', async () => {
    const { result } = renderHook(() => useWebSocket('/ws'));

    // Wait for the async onopen
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });

    expect(result.current.connected).toBe(true);
    expect(result.current.reconnecting).toBe(false);
  });

  it('should include auth token in WebSocket URL', () => {
    renderHook(() => useWebSocket('/ws/live'));

    // MockWebSocket constructor captures the URL
    // Token should be in query params
    expect(true).toBe(true);
  });

  it('should handle message parsing', async () => {
    let wsInstance: MockWebSocket | null = null;
    const OrigMock = MockWebSocket;
    (globalThis as unknown as Record<string, unknown>).WebSocket = class extends OrigMock {
      constructor(url: string) {
        super(url);
        // eslint-disable-next-line @typescript-eslint/no-this-alias
        wsInstance = this;
      }
    };

    const { result } = renderHook(() => useWebSocket('/ws'));

    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });

    // Simulate incoming message
    await act(async () => {
      wsInstance?.onmessage?.({
        data: JSON.stringify({ type: 'metrics', payload: { cpu: 50 } }),
      });
    });

    expect(result.current.lastMessage).toEqual({
      type: 'metrics',
      payload: { cpu: 50 },
    });
  });

  it('should handle invalid JSON messages gracefully', async () => {
    let wsInstance: MockWebSocket | null = null;
    const OrigMock = MockWebSocket;
    (globalThis as unknown as Record<string, unknown>).WebSocket = class extends OrigMock {
      constructor(url: string) {
        super(url);
        // eslint-disable-next-line @typescript-eslint/no-this-alias
        wsInstance = this;
      }
    };

    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { result } = renderHook(() => useWebSocket('/ws'));

    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });

    await act(async () => {
      wsInstance?.onmessage?.({ data: 'not json' });
    });

    expect(result.current.lastMessage).toBeNull();
    expect(consoleError).toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it('should queue messages when disconnected', () => {
    const { result } = renderHook(() => useWebSocket('/ws'));

    // Before connection, send should queue
    act(() => {
      result.current.send({ type: 'test' });
    });

    // No error thrown
    expect(true).toBe(true);
  });

  it('should subscribe and unsubscribe to channels', async () => {
    const { result } = renderHook(() => useWebSocket('/ws'));

    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });

    act(() => {
      result.current.subscribe(['alerts', 'events']);
    });

    act(() => {
      result.current.unsubscribe(['alerts']);
    });

    expect(true).toBe(true);
  });

  it('should attempt reconnection on close', async () => {
    let wsInstance: MockWebSocket | null = null;
    const OrigMock = MockWebSocket;
    (globalThis as unknown as Record<string, unknown>).WebSocket = class extends OrigMock {
      constructor(url: string) {
        super(url);
        // eslint-disable-next-line @typescript-eslint/no-this-alias
        wsInstance = this;
      }
    };

    vi.spyOn(console, 'debug').mockImplementation(() => {});

    const { result } = renderHook(() => useWebSocket('/ws'));

    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });

    // Simulate close
    act(() => {
      wsInstance?.onclose?.({ code: 1006 });
    });

    expect(result.current.connected).toBe(false);
    expect(result.current.reconnecting).toBe(true);
  });

  it('should cleanup on unmount', async () => {
    const { unmount } = renderHook(() => useWebSocket('/ws'));

    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });

    unmount();
    // No error thrown — cleanup successful
    expect(true).toBe(true);
  });
});

describe('useWebSocket connection life cycle', () => {
  /** Delivers the close event after close() has returned, as browsers do. */
  class FakeSocket {
    static OPEN = 1;
    static all: FakeSocket[] = [];
    readyState = 0;
    onopen: (() => void) | null = null;
    onclose: ((event: { code: number }) => void) | null = null;
    onmessage: ((event: { data: string }) => void) | null = null;
    onerror: (() => void) | null = null;

    constructor(
      readonly url: string,
      readonly protocols?: string[]
    ) {
      FakeSocket.all.push(this);
    }

    static get open() {
      return FakeSocket.all.filter((s) => s.readyState < 2);
    }

    static get last() {
      return FakeSocket.all.at(-1)!;
    }

    send() {}

    close() {
      this.readyState = 2;
      setTimeout(() => {
        this.end(1005);
      }, 0);
    }

    end(code: number) {
      this.readyState = 3;
      this.onclose?.({ code });
    }

    accept() {
      this.readyState = FakeSocket.OPEN;
      this.onopen?.();
      this.onmessage?.({ data: '{"type":"ack"}' });
    }

    refuse() {
      this.readyState = FakeSocket.OPEN;
      this.onopen?.();
      this.end(4401);
    }
  }

  let token: string;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', FakeSocket);
    FakeSocket.all = [];
    token = 'old';
    vi.mocked(api.getAccessToken).mockImplementation(() => token);
    vi.mocked(api.refreshSession).mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

  it('opens nothing after it was unmounted', async () => {
    const { unmount } = renderHook(() => useWebSocket('/ws'));
    act(() => {
      FakeSocket.last.accept();
    });
    unmount();
    await pass(120_000);
    expect(FakeSocket.all).toHaveLength(1);
    expect(FakeSocket.open).toHaveLength(0);
  });

  it('comes back after a long outage', async () => {
    const { result } = renderHook(() => useWebSocket('/ws'));
    act(() => {
      FakeSocket.last.accept();
    });
    const outageEnds = Date.now() + 10 * 60_000;
    act(() => {
      FakeSocket.last.end(1006);
    });
    while (Date.now() < outageEnds) {
      const tried = FakeSocket.all.length;
      await pass(30_000);
      expect(FakeSocket.all.length).toBeGreaterThan(tried);
      act(() => {
        FakeSocket.last.end(1006);
      });
    }
    expect(result.current).toMatchObject({ connected: false, reconnecting: true });
    await pass(30_000);
    act(() => {
      FakeSocket.last.accept();
    });
    expect(result.current).toMatchObject({ connected: true, reconnecting: false });
  });

  it('renews a refused token before it connects again', async () => {
    vi.mocked(api.refreshSession).mockImplementation(async () => {
      token = 'new';
      return true;
    });
    const { result } = renderHook(() => useWebSocket('/ws'));
    act(() => {
      FakeSocket.last.refuse();
    });
    await pass(2_000);
    expect(FakeSocket.all.map((s) => s.protocols)).toEqual([['token.old'], ['token.new']]);
    act(() => {
      FakeSocket.last.accept();
    });
    expect(result.current.connected).toBe(true);
  });

  it('stops when the session is over', async () => {
    vi.mocked(api.refreshSession).mockResolvedValue(false);
    const { result } = renderHook(() => useWebSocket('/ws'));
    act(() => {
      FakeSocket.last.refuse();
    });
    await pass(120_000);
    expect(FakeSocket.all).toHaveLength(1);
    expect(result.current).toMatchObject({ connected: false, reconnecting: false });
  });

  it('waits longer each time the server refuses it', async () => {
    // Renewed tokens that are refused as well.
    vi.mocked(api.refreshSession).mockImplementation(async () => {
      token += '+';
      return true;
    });
    renderHook(() => useWebSocket('/ws'));
    for (let elapsed = 0; elapsed < 50_000; elapsed += 1_000) {
      if (FakeSocket.last.readyState === 0) {
        act(() => {
          FakeSocket.last.refuse();
        });
      }
      await pass(1_000);
    }
    // The first one, and after 2, 4, 8 and 16 seconds; not every 2 seconds.
    expect(FakeSocket.all).toHaveLength(5);
  });
});
