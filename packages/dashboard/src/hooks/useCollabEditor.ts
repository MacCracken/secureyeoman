/**
 * useCollabEditor — Yjs CRDT collaborative editor hook.
 *
 * Connects to /ws/collab/:docId, syncs a Y.Text, and exposes:
 *   - text: current string value of the shared text field
 *   - onTextChange: textarea onChange handler (applies diff to Y.Text)
 *   - presenceUsers: other users currently editing
 *   - connected: WebSocket connection status
 *
 * The servers hold the document and make it from the saved text exactly as seedDoc does, so that
 * a client that starts from the same text merges with it instead of adding a second copy (see
 * sharesHistory). A server up to 0.5.5 only relays, and the clients agree among themselves.
 */

import { useState, useEffect, useRef, useCallback } from 'react';
import * as Y from 'yjs';
import { getAccessToken, refreshSession } from '../api/client.js';

// Yjs / y-websocket protocol constants (mirrored from server)
const MSG_SYNC = 0;
const MSG_AWARENESS = 1;
const SYNC_STEP1 = 0;
const SYNC_STEP2 = 1;
const SYNC_UPDATE = 2;

/** How long to wait for the others in the room before treating the own copy as the current one. */
const JOIN_WAIT_MS = 1000;

const BASE_RECONNECT_DELAY_MS = 2_000;
const MAX_RECONNECT_DELAY_MS = 30_000;
/** Close codes of crates/sy-core/src/routes/ws_auth.rs and ws_collab.rs: a refused token. */
const CLOSE_UNAUTHENTICATED = 4401;
/** An id that is not valid, a refused user, no such document: asking again changes nothing. */
const CLOSE_FOR_GOOD = [4400, 4403, 4404];

/** FNV-1a, 32 bit: the range of a Yjs client id. */
function hash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

/**
 * The state of a new document holding `text`. Clients that start from the same text produce the
 * same operations, which merge into one copy.
 */
export function seedDoc(fieldName: string, text: string): Uint8Array {
  const doc = new Y.Doc();
  doc.clientID = hash(text);
  // Present for an empty text too, so that every document has a recognisable origin.
  doc.getMap('seed').set('length', text.length);
  doc.getText(fieldName).insert(0, text);
  return Y.encodeStateAsUpdate(doc);
}

/** Whether `state` can be merged into `doc`: it is empty, or has operations in common with it. */
function sharesHistory(doc: Y.Doc, state: Uint8Array): boolean {
  const known = Y.decodeStateVector(Y.encodeStateVector(doc));
  const received = Y.decodeStateVector(Y.encodeStateVectorFromUpdate(state));
  return received.size === 0 || [...received.keys()].some((client) => known.has(client));
}

/** Change `ytext` into `val`, touching only what differs, so that concurrent edits merge. */
function applyEdit(ytext: Y.Text, val: string): void {
  const old = ytext.toString();
  const max = Math.min(old.length, val.length);
  const isHalf = (code: number) => code >= 0xd800 && code <= 0xdfff;
  let start = 0;
  while (start < max && old[start] === val[start]) start++;
  // Never between the halves of a surrogate pair: Yjs replaces a split character.
  while (start > 0 && isHalf(old.charCodeAt(start - 1))) start--;
  let end = 0;
  while (end < max - start && old.at(-1 - end) === val.at(-1 - end)) end++;
  while (end > 0 && isHalf(old.charCodeAt(old.length - end))) end--;
  ytext.delete(start, old.length - start - end);
  ytext.insert(start, val.slice(start, val.length - end));
}

function syncMessage(type: number, payload: Uint8Array): Uint8Array<ArrayBuffer> {
  const msg = new Uint8Array(2 + payload.length);
  msg[0] = MSG_SYNC;
  msg[1] = type;
  msg.set(payload, 2);
  return msg;
}

export interface PresenceUser {
  clientId: string;
  name: string;
  color: string;
}

export interface CollabEditorState {
  text: string;
  onTextChange: (val: string) => void;
  presenceUsers: PresenceUser[];
  connected: boolean;
}

/**
 * When docId is null the hook is "disabled": no WebSocket is opened and
 * text/onTextChange behave like ordinary controlled state. This lets callers
 * unconditionally invoke the hook while only activating collab when a real
 * document is being edited.
 */
export function useCollabEditor(
  docId: string | null,
  fieldName: string,
  initialText = ''
): CollabEditorState {
  const [text, setText] = useState(initialText);
  const [presenceUsers, setPresenceUsers] = useState<PresenceUser[]>([]);
  const [connected, setConnected] = useState(false);

  const editRef = useRef<((val: string) => void) | null>(null);
  const wsRef = useRef<WebSocket | null>(null);

  // Sync initialText into plain state when disabled (docId === null)
  useEffect(() => {
    if (docId === null) {
      setText(initialText);
    }
  }, [initialText, docId]);

  useEffect(() => {
    if (docId === null) return;

    let ydoc: Y.Doc;
    const openDoc = (state: Uint8Array) => {
      const opened = new Y.Doc();
      Y.applyUpdate(opened, state);
      ydoc = opened;
      const ytext = ydoc.getText(fieldName);
      ytext.observe(() => {
        setText(ytext.toString());
      });
      setText(ytext.toString());
    };
    // Shown, and editable, before the WebSocket connects
    openDoc(seedDoc(fieldName, initialText));

    let disposed = false;
    let attempts = 0;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;

    // Until the others had a chance to answer, nothing is sent: they may have edited the text
    // since this client read its copy.
    let joined = false;
    let unsent = false;
    let joinTimer: ReturnType<typeof setTimeout> | undefined;

    // Always the full state, so that every client in the room can tell where it comes from.
    const sendState = (type: number) => {
      const ws = wsRef.current;
      if (ws?.readyState !== WebSocket.OPEN) return;
      ws.send(syncMessage(type, Y.encodeStateAsUpdate(ydoc)));
    };
    const sendEdit = () => {
      unsent = !joined;
      if (joined) sendState(SYNC_UPDATE);
    };
    const join = () => {
      if (joined) return;
      joined = true;
      // Not in onopen: a refused socket opens too, just to be closed with a reason.
      attempts = 0;
      clearTimeout(joinTimer);
      if (unsent) sendEdit();
    };

    editRef.current = (val) => {
      ydoc.transact(() => {
        applyEdit(ydoc.getText(fieldName), val);
      });
      sendEdit();
    };

    const connect = () => {
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const host = window.location.host;
      const token = getAccessToken();
      const url = `${protocol}//${host}/ws/collab/${encodeURIComponent(docId)}`;

      const ws = token ? new WebSocket(url, [`token.${token}`]) : new WebSocket(url);
      ws.binaryType = 'arraybuffer';
      wsRef.current = ws;

      ws.onopen = () => {
        setConnected(true);
        // Sync step 1 with the state vector of an empty document: asks for everything
        ws.send(syncMessage(SYNC_STEP1, Y.encodeStateVector(new Y.Doc())));
        joinTimer = setTimeout(join, JOIN_WAIT_MS);
      };

      ws.onmessage = (event: MessageEvent<ArrayBuffer>) => {
        const data = new Uint8Array(event.data);
        const msgType = data[0];

        if (msgType === MSG_SYNC) {
          const syncType = data[1];
          const payload = data.subarray(2);

          if (syncType === SYNC_STEP1) {
            // Someone else joined. A client that is still joining has nothing to vouch for.
            if (joined) sendState(SYNC_STEP2);
          } else {
            // SYNC_STEP2 or SYNC_UPDATE: the state of another client
            try {
              if (sharesHistory(ydoc, payload)) {
                Y.applyUpdate(ydoc, payload);
              } else {
                // It started from another text than this client: merging would keep both.
                openDoc(payload);
                unsent = false;
              }
              join();
            } catch {
              // Ignore malformed updates
            }
          }
        } else if (msgType === MSG_AWARENESS) {
          // Awareness payload: JSON string after the first byte
          try {
            const json = new TextDecoder().decode(data.subarray(1));
            const parsed = JSON.parse(json) as {
              type: string;
              users: PresenceUser[];
            };
            if (parsed.type === 'awareness' && Array.isArray(parsed.users)) {
              setPresenceUsers(parsed.users);
            }
          } catch {
            // Non-fatal
          }
        }
      };

      ws.onclose = (event) => {
        // The close event of the cleanup's close() fires later, when the state may already be
        // about the next document.
        if (disposed) return;
        setConnected(false);
        setPresenceUsers([]);
        // What is typed from now on is sent once the others answered again, along with what was
        // typed last: it may not have arrived.
        unsent ||= joined;
        joined = false;
        clearTimeout(joinTimer);
        if (CLOSE_FOR_GOOD.includes(event.code)) return;

        const reconnect = () => {
          if (disposed) return;
          const delay = Math.min(BASE_RECONNECT_DELAY_MS * 2 ** attempts, MAX_RECONNECT_DELAY_MS);
          attempts++;
          reconnectTimer = setTimeout(connect, delay);
        };
        // Another socket or request may have renewed the refused token in the meantime.
        if (event.code === CLOSE_UNAUTHENTICATED && token === getAccessToken()) {
          refreshSession().then((renewed) => {
            if (renewed) reconnect();
          }, reconnect);
        } else {
          reconnect();
        }
      };

      ws.onerror = () => {
        // onclose will fire after onerror
      };
    };
    connect();

    return () => {
      disposed = true;
      clearTimeout(joinTimer);
      clearTimeout(reconnectTimer);
      editRef.current = null;
      ydoc.destroy();
      wsRef.current?.close();
      wsRef.current = null;
      setConnected(false);
      setPresenceUsers([]);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docId, fieldName]);

  const onTextChange = useCallback((val: string) => {
    // Disabled: plain controlled state
    if (editRef.current) editRef.current(val);
    else setText(val);
  }, []);

  return { text, onTextChange, presenceUsers, connected };
}
