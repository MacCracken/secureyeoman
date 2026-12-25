/**
 * WebSocket Hook for Real-time Updates
 *
 * Connects to the SecureYeoman gateway for live metrics.
 * Buffers subscription requests when disconnected and replays on reconnect.
 */

import { useState, useEffect, useCallback, useRef } from 'react';
import { getAccessToken, refreshSession } from '../api/client.js';
import type { WebSocketMessage } from '../types.js';

interface UseWebSocketReturn {
  connected: boolean;
  reconnecting: boolean;
  lastMessage: WebSocketMessage | null;
  send: (message: unknown) => void;
  subscribe: (channels: string[]) => void;
  unsubscribe: (channels: string[]) => void;
}

const MAX_QUEUE_SIZE = 100;
const BASE_RECONNECT_DELAY_MS = 2_000;
const MAX_RECONNECT_DELAY_MS = 30_000;
/** Close code of a refused token (crates/sy-core/src/routes/ws_auth.rs). */
const CLOSE_UNAUTHENTICATED = 4401;

export function useWebSocket(path: string): UseWebSocketReturn {
  const [connected, setConnected] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [lastMessage, setLastMessage] = useState<WebSocketMessage | null>(null);
  const wsRef = useRef<WebSocket | null>(null);

  // Track subscribed channels for re-subscription
  const subscribedChannelsRef = useRef(new Set());
  // Queue messages while disconnected
  const messageQueueRef = useRef<unknown[]>([]);

  useEffect(() => {
    let disposed = false;
    let attempts = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const reconnect = () => {
      if (disposed) return;
      setReconnecting(true);
      const delay = Math.min(BASE_RECONNECT_DELAY_MS * 2 ** attempts, MAX_RECONNECT_DELAY_MS);
      attempts++;
      timer = setTimeout(connect, delay);
    };

    const connect = () => {
      // Build WebSocket URL — auth via Sec-WebSocket-Protocol subprotocol
      // (avoids leaking tokens in browser history, server logs, and referrer headers)
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const host = window.location.host;
      const token = getAccessToken();
      const url = `${protocol}//${host}${path}`;

      try {
        const ws = token ? new WebSocket(url, [`token.${token}`]) : new WebSocket(url);
        wsRef.current = ws;

        ws.onopen = () => {
          setConnected(true);
          setReconnecting(false);

          // Re-subscribe to previously tracked channels
          const channels = Array.from(subscribedChannelsRef.current);
          if (channels.length > 0) {
            ws.send(
              JSON.stringify({
                type: 'subscribe',
                payload: { channels },
              })
            );
          } else {
            // Default subscriptions
            ws.send(
              JSON.stringify({
                type: 'subscribe',
                payload: { channels: ['metrics', 'tasks', 'security'] },
              })
            );
            subscribedChannelsRef.current = new Set(['metrics', 'tasks', 'security']);
          }

          // Flush queued messages
          const queue = messageQueueRef.current.splice(0);
          for (const msg of queue) {
            ws.send(JSON.stringify(msg));
          }
        };

        ws.onmessage = (event) => {
          // Not in onopen: a refused socket opens too, just to be closed with a reason.
          attempts = 0;
          try {
            const message = JSON.parse(event.data) as WebSocketMessage;
            setLastMessage(message);
          } catch (error) {
            // eslint-disable-next-line no-console
            console.error('Failed to parse WebSocket message:', error);
          }
        };

        ws.onclose = (event) => {
          // The close event of the cleanup's close() arrives after it.
          if (disposed) return;
          setConnected(false);
          wsRef.current = null;

          // Another socket or request may have renewed the refused token in the meantime.
          if (event.code === CLOSE_UNAUTHENTICATED && token === getAccessToken()) {
            refreshSession().then((renewed) => {
              if (renewed) reconnect();
              else setReconnecting(false);
            }, reconnect);
          } else {
            reconnect();
          }
        };

        ws.onerror = () => {
          // Suppress noisy console errors — onclose handles reconnection
        };
      } catch (error) {
        // eslint-disable-next-line no-console
        console.error('Failed to create WebSocket:', error);
      }
    };

    connect();

    return () => {
      disposed = true;
      clearTimeout(timer);
      wsRef.current?.close();
      setConnected(false);
    };
  }, [path]);

  const send = useCallback((message: unknown) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify(message));
    } else {
      // Queue the message if disconnected
      if (messageQueueRef.current.length < MAX_QUEUE_SIZE) {
        messageQueueRef.current.push(message);
      }
    }
  }, []);

  const subscribe = useCallback(
    (channels: string[]) => {
      for (const ch of channels) {
        subscribedChannelsRef.current.add(ch);
      }
      send({
        type: 'subscribe',
        payload: { channels },
      });
    },
    [send]
  );

  const unsubscribe = useCallback(
    (channels: string[]) => {
      for (const ch of channels) {
        subscribedChannelsRef.current.delete(ch);
      }
      send({
        type: 'unsubscribe',
        payload: { channels },
      });
    },
    [send]
  );

  return {
    connected,
    reconnecting,
    lastMessage,
    send,
    subscribe,
    unsubscribe,
  };
}
