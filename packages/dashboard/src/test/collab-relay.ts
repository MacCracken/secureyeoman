import { vi } from 'vitest';

/**
 * Stands in for /ws/collab (crates/sy-core/src/routes/ws_collab.rs): passes a message on to every
 * other client in the room, in order, never back to its sender, and keeps nothing.
 */
export function stubCollabRelay(): void {
  const clients = new Set<RelaySocket>();

  class RelaySocket {
    static readonly OPEN = 1;
    readyState = 0;
    binaryType = 'arraybuffer';
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: ArrayBuffer }) => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: (() => void) | null = null;

    constructor(readonly url: string) {
      queueMicrotask(() => {
        this.readyState = RelaySocket.OPEN;
        clients.add(this);
        this.onopen?.();
      });
    }

    send(data: Uint8Array): void {
      const copy = data.slice().buffer;
      for (const other of clients) {
        if (other === this || other.url !== this.url) continue;
        queueMicrotask(() => other.onmessage?.({ data: copy }));
      }
    }

    close(): void {
      clients.delete(this);
      this.readyState = 3;
      this.onclose?.();
    }
  }

  vi.stubGlobal('WebSocket', RelaySocket);
}
