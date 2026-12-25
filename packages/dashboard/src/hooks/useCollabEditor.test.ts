/**
 * useCollabEditor hook tests.
 *
 * Uses a minimal WebSocket mock (no real network). The mock captures
 * sent binary messages so we can verify the Yjs sync protocol.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import * as Y from 'yjs';
import { stubCollabRelay } from '../test/collab-relay';

// ── WebSocket mock ────────────────────────────────────────────────────────

class MockWebSocket {
  static instances: MockWebSocket[] = [];
  static OPEN = 1;
  static CLOSED = 3;
  readyState: number = 1; // OPEN
  binaryType = 'arraybuffer';
  sent: Uint8Array[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: ArrayBuffer }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  url: string;
  protocols: string | string[] | undefined;

  constructor(url: string, protocols?: string | string[]) {
    this.url = url;
    this.protocols = protocols;
    MockWebSocket.instances.push(this);
    // Trigger onopen asynchronously
    setTimeout(() => this.onopen?.(), 0);
  }

  send(data: Uint8Array): void {
    this.sent.push(data);
  }

  close(code = 1000): void {
    this.readyState = 3; // CLOSED
    this.onclose?.({ code });
  }

  /** Simulate receiving a binary message from the server */
  simulateMessage(data: Uint8Array): void {
    // Copy into a plain ArrayBuffer to satisfy the type
    const buf = data.buffer.slice(
      data.byteOffset,
      data.byteOffset + data.byteLength
    ) as ArrayBuffer;
    this.onmessage?.({ data: buf });
  }
}

// ── Mock getAccessToken ──────────────────────────────────────────────────

const { session } = vi.hoisted(() => ({
  session: { token: 'test-token', refresh: vi.fn<() => Promise<boolean>>() },
}));
vi.mock('../api/client.js', () => ({
  getAccessToken: () => session.token,
  refreshSession: session.refresh,
}));

// ── Constants ─────────────────────────────────────────────────────────────

const MSG_SYNC = 0;
const MSG_AWARENESS = 1;
const SYNC_STEP1 = 0;
const SYNC_STEP2 = 1;

function makeSyncStep2(doc: Y.Doc): Uint8Array {
  const update = Y.encodeStateAsUpdate(doc);
  const msg = new Uint8Array(2 + update.length);
  msg[0] = MSG_SYNC;
  msg[1] = SYNC_STEP2;
  msg.set(update, 2);
  return msg;
}

function makeAwarenessMsg(
  users: Array<{ clientId: string; name: string; color: string }>
): Uint8Array {
  const json = JSON.stringify({ type: 'awareness', users });
  const bytes = new TextEncoder().encode(json);
  const msg = new Uint8Array(1 + bytes.length);
  msg[0] = MSG_AWARENESS;
  msg.set(bytes, 1);
  return msg;
}

// ── Tests ─────────────────────────────────────────────────────────────────

describe('useCollabEditor', () => {
  beforeEach(() => {
    MockWebSocket.instances = [];
    vi.stubGlobal('WebSocket', MockWebSocket);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  // Lazy import inside tests so the mock is in place
  async function importHook() {
    const { useCollabEditor } = await import('./useCollabEditor.js');
    return useCollabEditor;
  }

  it('does not open a WebSocket when docId is null', async () => {
    const useCollabEditor = await importHook();
    renderHook(() => useCollabEditor(null, 'systemPrompt', 'initial'));
    expect(MockWebSocket.instances.length).toBe(0);
  });

  it('opens a WebSocket with correct URL when docId is provided', async () => {
    const useCollabEditor = await importHook();
    renderHook(() =>
      useCollabEditor('personality:aaaa-0000-0000-0000-000000000001', 'systemPrompt', '')
    );
    expect(MockWebSocket.instances.length).toBe(1);
    expect(MockWebSocket.instances[0]!.url).toContain('/ws/collab/');
    expect(MockWebSocket.instances[0]!.protocols).toEqual(['token.test-token']);
  });

  it('sends sync step 1 on open', async () => {
    const useCollabEditor = await importHook();
    renderHook(() =>
      useCollabEditor('personality:aaaa-0000-0000-0000-000000000002', 'systemPrompt', '')
    );
    // Wait for onopen to fire
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    const ws = MockWebSocket.instances[0]!;
    const syncStep1 = ws.sent.find((m) => m[0] === MSG_SYNC && m[1] === SYNC_STEP1);
    expect(syncStep1).toBeDefined();
  });

  it('updates text state when a SYNC_STEP2 message is received', async () => {
    const useCollabEditor = await importHook();
    const { result } = renderHook(() =>
      useCollabEditor('personality:aaaa-0000-0000-0000-000000000003', 'systemPrompt', '')
    );

    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });

    const ws = MockWebSocket.instances[0]!;

    // Server sends a doc update with 'Hello'
    const serverDoc = new Y.Doc();
    serverDoc.getText('systemPrompt').insert(0, 'Hello');
    const step2 = makeSyncStep2(serverDoc);

    act(() => {
      ws.simulateMessage(step2);
    });

    expect(result.current.text).toBe('Hello');
  });

  it('sends an update to the server when onTextChange is called', async () => {
    const useCollabEditor = await importHook();
    const { result } = renderHook(() =>
      useCollabEditor('personality:aaaa-0000-0000-0000-000000000004', 'systemPrompt', '')
    );

    // Wait for WS to open and sync step 1 to be sent
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });

    const ws = MockWebSocket.instances[MockWebSocket.instances.length - 1]!;
    // Nothing is sent before another client answered (or a second passed without an answer)
    act(() => {
      ws.simulateMessage(makeSyncStep2(new Y.Doc()));
    });
    // Clear messages sent during connection
    ws.sent.length = 0;

    await act(async () => {
      result.current.onTextChange('New value');
    });

    // Should have sent a SYNC_UPDATE (type 2) to the server
    const update = ws.sent.find((m) => m[0] === MSG_SYNC && m[1] === 2);
    expect(update).toBeDefined();
  });

  it('updates presenceUsers from awareness messages', async () => {
    const useCollabEditor = await importHook();
    const { result } = renderHook(() =>
      useCollabEditor('personality:aaaa-0000-0000-0000-000000000005', 'systemPrompt', '')
    );

    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });

    const ws = MockWebSocket.instances[0]!;
    const awarenessMsg = makeAwarenessMsg([{ clientId: 'c1', name: 'Alice', color: '#ff0000' }]);

    act(() => {
      ws.simulateMessage(awarenessMsg);
    });

    expect(result.current.presenceUsers).toEqual([
      { clientId: 'c1', name: 'Alice', color: '#ff0000' },
    ]);
  });

  it('clears presenceUsers and connected on disconnect', async () => {
    const useCollabEditor = await importHook();
    const { result, unmount } = renderHook(() =>
      useCollabEditor('personality:aaaa-0000-0000-0000-000000000006', 'systemPrompt', '')
    );

    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });

    act(() => {
      unmount();
    });

    expect(result.current.presenceUsers).toEqual([]);
  });

  it('stays connected to the next document when the last connection reports its end', async () => {
    const useCollabEditor = await importHook();
    const { result, rerender } = renderHook((id: string) => useCollabEditor(id, 'text'), {
      initialProps: 'personality:a',
    });
    const last = MockWebSocket.instances[0]!;
    // Like in a browser, where it is reported some time after close().
    last.close = () => undefined;
    rerender('personality:b');
    await waitFor(() => {
      expect(result.current.connected).toBe(true);
    });
    act(() => {
      last.onclose?.({ code: 1000 });
    });
    expect(result.current.connected).toBe(true);
  });

  it('plain-state fallback when docId is null and onTextChange is called', async () => {
    const useCollabEditor = await importHook();
    const { result } = renderHook(() => useCollabEditor(null, 'systemPrompt', 'init'));

    act(() => {
      result.current.onTextChange('updated');
    });

    expect(result.current.text).toBe('updated');
    expect(result.current.connected).toBe(false);
    expect(result.current.presenceUsers).toEqual([]);
  });
});

describe('useCollabEditor when the server ends the connection', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    MockWebSocket.instances = [];
    vi.stubGlobal('WebSocket', MockWebSocket);
    session.token = 'expired';
    session.refresh.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    session.token = 'test-token';
  });

  const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

  async function open() {
    const { useCollabEditor } = await import('./useCollabEditor.js');
    const hook = renderHook(() => useCollabEditor('personality:p1', 'systemPrompt', 'Be kind.'));
    await pass(0);
    return hook;
  }
  /** The text of an update for the others. */
  const textIn = (sent: Uint8Array) => {
    expect([sent[0], sent[1]]).toEqual([MSG_SYNC, 2]);
    const received = new Y.Doc();
    Y.applyUpdate(received, sent.subarray(2));
    return received.getText('systemPrompt').toString();
  };
  const refuse = (code = 4401) => {
    act(() => {
      MockWebSocket.instances.at(-1)!.close(code);
    });
  };

  it('renews the session, connects again and sends what was typed meanwhile', async () => {
    session.refresh.mockImplementation(async () => {
      session.token = 'fresh';
      return true;
    });
    const { result } = await open();
    refuse();
    expect(result.current.connected).toBe(false);
    act(() => {
      result.current.onTextChange('Be kind. Always.');
    });
    await pass(2_001);

    expect(session.refresh).toHaveBeenCalledTimes(1);
    expect(MockWebSocket.instances.map((ws) => ws.protocols)).toEqual([
      ['token.expired'],
      ['token.fresh'],
    ]);
    expect(result.current.connected).toBe(true);

    await pass(1_000);
    expect(textIn(MockWebSocket.instances[1]!.sent.at(-1)!)).toBe('Be kind. Always.');
  });

  it('takes the token that something else has renewed already', async () => {
    await open();
    session.token = 'fresh';
    refuse();
    await pass(2_000);
    expect(session.refresh).not.toHaveBeenCalled();
    expect(MockWebSocket.instances[1]!.protocols).toEqual(['token.fresh']);
  });

  it('tries again later when the server cannot be asked', async () => {
    session.refresh.mockRejectedValue(new TypeError('Failed to fetch'));
    await open();
    refuse();
    await pass(2_000);
    expect(MockWebSocket.instances).toHaveLength(2);
    refuse();
    // Longer every time
    await pass(2_000);
    expect(MockWebSocket.instances).toHaveLength(2);
    await pass(2_000);
    expect(MockWebSocket.instances).toHaveLength(3);
  });

  it.each([
    ['the session is over', 4401],
    ['the user may not edit the document', 4403],
    ['there is no such document', 4404],
    ['the id is not one of a document', 4400],
  ])('stays disconnected when %s', async (_why, code) => {
    session.refresh.mockResolvedValue(false);
    await open();
    refuse(code);
    await pass(60_000);
    expect(MockWebSocket.instances).toHaveLength(1);
  });

  it('connects again after the connection was lost, and repeats what may not have arrived', async () => {
    const { result } = await open();
    await pass(1_000);
    act(() => {
      result.current.onTextChange('Be kind. Always.');
    });
    refuse(1006);
    expect(result.current.connected).toBe(false);
    await pass(2_001);
    expect(MockWebSocket.instances).toHaveLength(2);
    expect(result.current.connected).toBe(true);
    expect(session.refresh).not.toHaveBeenCalled();

    await pass(1_000);
    expect(textIn(MockWebSocket.instances[1]!.sent.at(-1)!)).toBe('Be kind. Always.');
  });

  it('does not connect again after it was closed', async () => {
    let renewed!: (ok: boolean) => void;
    session.refresh.mockReturnValue(new Promise((resolve) => (renewed = resolve)));
    const { unmount } = await open();
    refuse();
    unmount();
    renewed(true);
    await pass(60_000);
    expect(MockWebSocket.instances).toHaveLength(1);
  });
});

describe('useCollabEditor with several clients in the room', () => {
  const DOC = 'personality:0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';

  beforeEach(() => {
    vi.useFakeTimers();
    stubCollabRelay();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

  async function join(savedText: string) {
    const { useCollabEditor } = await import('./useCollabEditor.js');
    const { result } = renderHook(() => useCollabEditor(DOC, 'systemPrompt', savedText));
    await pass(0);
    return {
      get text() {
        return result.current.text;
      },
      /** Types like a textarea does: hands over the whole new value. */
      type(change: (text: string) => string) {
        act(() => {
          result.current.onTextChange(change(result.current.text));
        });
      },
    };
  }

  it('shows the text once when a second client joins', async () => {
    const a = await join('Be kind.');
    await pass(5000);
    const b = await join('Be kind.');
    await pass(5000);
    b.type((t) => t + ' Always.');
    await pass(0);

    expect(a.text).toBe('Be kind. Always.');
    expect(b.text).toBe('Be kind. Always.');
  });

  it('shows the text once when both join at the same moment', async () => {
    const [a, b] = [await join('Be kind.'), await join('Be kind.')];
    await pass(5000);
    a.type((t) => t + ' Always.');
    await pass(0);
    b.type((t) => 'You: ' + t);
    await pass(0);

    expect(a.text).toBe('You: Be kind. Always.');
    expect(b.text).toBe('You: Be kind. Always.');
  });

  it('joins what the others are editing, also from an outdated copy', async () => {
    const a = await join('New text.');
    await pass(5000);
    a.type((t) => t + ' Not saved yet.');
    await pass(0);

    const b = await join('Old text.');
    await pass(5000);
    expect(b.text).toBe('New text. Not saved yet.');

    b.type((t) => t + ' Agreed.');
    await pass(0);
    a.type((t) => t + ' Good.');
    await pass(0);
    expect(a.text).toBe('New text. Not saved yet. Agreed. Good.');
    expect(b.text).toBe(a.text);
  });

  it('merges what was typed before the others answered', async () => {
    const a = await join('Be kind.');
    await pass(5000);
    const { useCollabEditor } = await import('./useCollabEditor.js');
    const { result: b } = renderHook(() => useCollabEditor(DOC, 'systemPrompt', 'Be kind.'));
    act(() => {
      b.current.onTextChange('Be kind. Always.');
    });
    await pass(5000);

    expect(a.text).toBe('Be kind. Always.');
    expect(b.current.text).toBe('Be kind. Always.');
  });

  it('merges edits made at the same moment', async () => {
    const [a, b] = [await join('one two'), await join('one two')];
    await pass(5000);
    // Neither has seen the other's edit yet.
    a.type(() => 'one, two');
    b.type(() => 'one two three');
    await pass(0);

    expect(a.text).toBe('one, two three');
    expect(b.text).toBe('one, two three');
  });

  it('keeps its text when another client answers with an empty document', async () => {
    const { useCollabEditor } = await import('./useCollabEditor.js');
    vi.stubGlobal('WebSocket', MockWebSocket);
    MockWebSocket.instances = [];
    const { result } = renderHook(() => useCollabEditor(DOC, 'systemPrompt', 'Be kind.'));
    await pass(0);
    act(() => {
      MockWebSocket.instances[0]!.simulateMessage(makeSyncStep2(new Y.Doc()));
    });
    expect(result.current.text).toBe('Be kind.');
  });

  it('keeps characters outside the basic plane whole', async () => {
    const [a, b] = [await join('mood: 😀!'), await join('mood: 😀!')];
    await pass(5000);
    // Both emoji start with the same half of a surrogate pair.
    a.type(() => 'mood: 😁!');
    await pass(0);
    expect(b.text).toBe('mood: 😁!');
  });
});
