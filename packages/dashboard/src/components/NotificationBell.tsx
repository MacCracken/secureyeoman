/* eslint-disable react-hooks/purity */
/**
 * Notification Bell
 *
 * Shows what the server has stored (GET /notifications, loaded again every minute and whenever
 * the `notifications` channel of the WebSocket reports one), together with the security and task
 * events the WebSocket delivers, which are kept in this browser only.
 */

import { useState, useEffect, useRef } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Bell,
  X,
  Check,
  Trash2,
  Shield,
  CheckCircle,
  XCircle,
  AlertTriangle,
  Activity,
} from 'lucide-react';
import { useWebSocket } from '../hooks/useWebSocket';
import { useNotificationPrefs, wantsNotification } from '../hooks/useNotificationPrefs';
import {
  fetchNotifications,
  markNotificationRead,
  markAllNotificationsRead,
  deleteNotification,
} from '../api/client';
import { ErrorNote } from './common/ErrorNote';
import type { WebSocketMessage, ServerNotification } from '../types';

// ─── Local notification type (localStorage-backed) ────────────────────────────

interface LocalNotification {
  id: string;
  /** Discriminator: undefined means legacy local notification */
  origin: 'local';
  type: 'security' | 'rate_limit' | 'auth_failure' | 'task_completed' | 'task_failed';
  title: string;
  message: string;
  timestamp: number;
  read: boolean;
}

// ─── Unified display type ─────────────────────────────────────────────────────

interface DisplayNotification {
  /** Unique key for rendering */
  key: string;
  /** 'server' = DB-backed (markRead via API), 'local' = localStorage-backed */
  origin: 'server' | 'local';
  dbId?: string;
  type: string;
  title: string;
  message: string;
  timestamp: number;
  read: boolean;
}

// ─── localStorage helpers ─────────────────────────────────────────────────────

const STORAGE_KEY = 'friday_notifications';
const MAX_LOCAL = 50;
const REFRESH_MS = 60_000;
const CHANNELS = ['notifications', 'tasks', 'security'];

function loadLocal(): LocalNotification[] {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    return stored ? JSON.parse(stored) : [];
  } catch {
    return [];
  }
}

function saveLocal(notifications: LocalNotification[]): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(notifications.slice(0, MAX_LOCAL)));
}

// ─── Convert WS message to local notification ─────────────────────────────────

function wsMessageToLocal(msg: WebSocketMessage): LocalNotification | null {
  const ts = msg.timestamp || Date.now();
  const payload = msg.payload as Record<string, unknown> | undefined;

  if (msg.channel === 'security' && payload) {
    return {
      id: `sec-${ts}-${Math.random().toString(36).slice(2, 6)}`,
      origin: 'local',
      type:
        payload.type === 'rate_limit' || payload.type === 'auth_failure'
          ? payload.type
          : 'security',
      title: String(payload.type ?? 'Security Event').replace(/_/g, ' '),
      message: String(payload.message ?? 'Security event detected'),
      timestamp: ts,
      read: false,
    };
  }

  if (msg.channel === 'tasks' && payload) {
    const status = String(payload.status ?? '');
    if (status === 'completed' || status === 'failed') {
      return {
        id: `task-${ts}-${Math.random().toString(36).slice(2, 6)}`,
        origin: 'local',
        type: status === 'completed' ? 'task_completed' : 'task_failed',
        title: `Task ${status}`,
        message: String(payload.name ?? payload.id ?? 'Unknown task'),
        timestamp: ts,
        read: false,
      };
    }
  }

  return null;
}

function toDisplay(n: ServerNotification): DisplayNotification {
  return {
    key: `srv-${n.id}`,
    origin: 'server',
    dbId: n.id,
    type: n.type,
    title: n.title,
    message: n.body,
    timestamp: n.createdAt,
    read: n.readAt != null,
  };
}

/** One that is not there has been read or removed elsewhere, which is what was asked for. */
function ignoreMissing(err: unknown): void {
  if ((err as { status?: number }).status !== 404) throw err;
}

/** The server has no route to delete them all. */
async function deleteAllNotifications(): Promise<void> {
  for (;;) {
    const { notifications } = await fetchNotifications({ limit: 100 });
    if (notifications.length === 0) return;
    await Promise.all(notifications.map((n) => deleteNotification(n.id).catch(ignoreMissing)));
  }
}

function playSound(): void {
  try {
    const audio = new AudioContext();
    const tone = audio.createOscillator();
    const volume = audio.createGain();
    volume.gain.value = 0.1;
    tone.connect(volume).connect(audio.destination);
    tone.onended = () => void audio.close();
    tone.start();
    tone.stop(audio.currentTime + 0.15);
  } catch {
    // No audio on this device
  }
}

// ─── Component ────────────────────────────────────────────────────────────────

export function NotificationBell() {
  const [localNotifications, setLocalNotifications] = useState<LocalNotification[]>(loadLocal);
  // Pushed by the server but not in the stored list (yet)
  const [pushed, setPushed] = useState<ServerNotification[]>([]);
  const [open, setOpen] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const queryClient = useQueryClient();
  const [prefs] = useNotificationPrefs();
  const { lastMessage, subscribe } = useWebSocket('/ws/metrics');

  const stored = useQuery({
    queryKey: ['notifications'],
    queryFn: () => fetchNotifications({ limit: 50 }),
    refetchInterval: REFRESH_MS,
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['notifications'] });

  useEffect(() => {
    subscribe(CHANNELS);
  }, [subscribe]);

  // Process incoming WS messages
  useEffect(() => {
    if (!lastMessage) return;

    if (lastMessage.channel === 'notifications') {
      const { notification } = (lastMessage.payload ?? {}) as { notification?: ServerNotification };
      if (notification) {
        setPushed((prev) => [notification, ...prev.filter((n) => n.id !== notification.id)]);
      }
      void queryClient.invalidateQueries({ queryKey: ['notifications'] });
      return;
    }

    // Local WS event (security, task)
    const local = wsMessageToLocal(lastMessage);
    if (!local) return;
    setLocalNotifications((prev) => {
      if (prev.some((n) => n.id === local.id)) return prev;
      const next = [local, ...prev].slice(0, MAX_LOCAL);
      saveLocal(next);
      return next;
    });
  }, [lastMessage, queryClient]);

  // Click outside to close
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => {
      document.removeEventListener('mousedown', handler);
    };
  }, []);

  // ── Merged display list (newest first) ───────────────────────────────────────

  const localDisplays: DisplayNotification[] = localNotifications.map((n) => ({
    key: `loc-${n.id}`,
    origin: 'local' as const,
    type: n.type,
    title: n.title,
    message: n.message,
    timestamp: n.timestamp,
    read: n.read,
  }));

  const storedNotifications = stored.data?.notifications ?? [];
  const serverDisplays = [
    ...storedNotifications,
    ...pushed.filter((p) => !storedNotifications.some((n) => n.id === p.id)),
  ].map(toDisplay);

  const allNotifications: DisplayNotification[] = [...serverDisplays, ...localDisplays]
    .filter((n) => wantsNotification(prefs, n.type))
    .sort((a, b) => b.timestamp - a.timestamp)
    .slice(0, 50);

  const unread = allNotifications.filter((n) => !n.read);
  const unreadCount = unread.length;

  // A sound for what arrives while the page is open, not for what was there before
  const newestUnread = unread[0]?.timestamp ?? 0;
  const lastHeard = useRef<number | null>(null);
  useEffect(() => {
    if (stored.isPending) return;
    if (lastHeard.current !== null && newestUnread > lastHeard.current && prefs.sound) playSound();
    lastHeard.current = Math.max(lastHeard.current ?? 0, newestUnread);
  }, [newestUnread, prefs.sound, stored.isPending]);

  // ── Actions ──────────────────────────────────────────────────────────────────

  const updateLocal = (change: (prev: LocalNotification[]) => LocalNotification[]) => {
    setLocalNotifications((prev) => {
      const next = change(prev);
      saveLocal(next);
      return next;
    });
  };

  const readMut = useMutation({
    mutationFn: (id: string) => markNotificationRead(id).catch(ignoreMissing),
    onSuccess: (_, id) => {
      setPushed((prev) => prev.map((n) => (n.id === id ? { ...n, readAt: Date.now() } : n)));
    },
    onSettled: refresh,
  });

  const readAllMut = useMutation({
    mutationFn: markAllNotificationsRead,
    onSuccess: () => {
      setPushed((prev) => prev.map((n) => ({ ...n, readAt: n.readAt ?? Date.now() })));
    },
    onSettled: refresh,
  });

  const deleteMut = useMutation({
    mutationFn: (id: string) => deleteNotification(id).catch(ignoreMissing),
    onSuccess: (_, id) => {
      setPushed((prev) => prev.filter((n) => n.id !== id));
    },
    onSettled: refresh,
  });

  const deleteAllMut = useMutation({
    mutationFn: deleteAllNotifications,
    onSuccess: () => {
      setPushed([]);
    },
    onSettled: refresh,
  });

  const markAsRead = (item: DisplayNotification) => {
    if (item.read) return;
    if (item.dbId) {
      readMut.mutate(item.dbId);
    } else {
      updateLocal((prev) =>
        prev.map((n) => (`loc-${n.id}` === item.key ? { ...n, read: true } : n))
      );
    }
  };

  const markAllRead = () => {
    readAllMut.mutate();
    updateLocal((prev) => prev.map((n) => ({ ...n, read: true })));
  };

  const removeItem = (item: DisplayNotification) => {
    if (item.dbId) {
      deleteMut.mutate(item.dbId);
    } else {
      updateLocal((prev) => prev.filter((n) => `loc-${n.id}` !== item.key));
    }
  };

  const clearAll = () => {
    deleteAllMut.mutate();
    updateLocal(() => []);
  };

  // ── Icon helpers ──────────────────────────────────────────────────────────────

  const iconForType = (type: string) => {
    switch (type) {
      case 'security':
      case 'rate_limit':
      case 'auth_failure':
        return <Shield className="w-4 h-4 text-warning shrink-0" />;
      case 'task_completed':
        return <CheckCircle className="w-4 h-4 text-success shrink-0" />;
      case 'task_failed':
        return <XCircle className="w-4 h-4 text-destructive shrink-0" />;
      case 'heartbeat_alert':
        return <Activity className="w-4 h-4 text-warning shrink-0" />;
      default:
        return <AlertTriangle className="w-4 h-4 text-muted-foreground shrink-0" />;
    }
  };

  const formatTime = (ts: number) => {
    const diff = Date.now() - ts;
    if (diff < 60000) return 'Just now';
    if (diff < 3600000) return `${Math.floor(diff / 60000)}m ago`;
    if (diff < 86400000) return `${Math.floor(diff / 3600000)}h ago`;
    return new Date(ts).toLocaleDateString();
  };

  // ── Render ────────────────────────────────────────────────────────────────────

  return (
    <div ref={dropdownRef} className="relative">
      <button
        onClick={() => {
          setOpen((v) => !v);
        }}
        className="btn-ghost p-2 relative rounded-md border border-transparent hover:border-border"
        aria-label="Notifications"
        aria-expanded={open}
      >
        <Bell className="w-4 h-4" />
        {unreadCount > 0 && (
          <span className="absolute -top-0.5 -right-0.5 w-4 h-4 bg-destructive text-destructive-foreground text-[10px] font-bold rounded-full flex items-center justify-center">
            {unreadCount > 9 ? '9+' : unreadCount}
          </span>
        )}
      </button>

      {open && (
        <div className="absolute right-0 top-full mt-1 w-80 bg-card border rounded-md shadow-lg z-50 max-h-96 flex flex-col">
          {/* Header */}
          <div className="flex items-center justify-between px-3 py-2 border-b">
            <h3 className="text-sm font-medium">Notifications</h3>
            <div className="flex items-center gap-1">
              {unreadCount > 0 && (
                <button
                  onClick={markAllRead}
                  className="btn-ghost p-1 text-xs text-muted-foreground hover:text-foreground"
                  aria-label="Mark all as read"
                  title="Mark all read"
                >
                  <Check className="w-3 h-3" />
                </button>
              )}
              {allNotifications.length > 0 && (
                <button
                  onClick={clearAll}
                  className="btn-ghost p-1 text-xs text-muted-foreground hover:text-destructive"
                  aria-label="Clear all notifications"
                  title="Clear all"
                >
                  <Trash2 className="w-3 h-3" />
                </button>
              )}
            </div>
          </div>

          <ErrorNote
            error={stored.error}
            prefix="Could not load the notifications"
            className="px-3 py-2"
          />
          <ErrorNote
            error={readMut.error ?? readAllMut.error}
            prefix="Could not mark as read"
            className="px-3 py-2"
          />
          <ErrorNote
            error={deleteMut.error ?? deleteAllMut.error}
            prefix="Could not remove"
            className="px-3 py-2"
          />

          {/* Notification List */}
          <div className="overflow-y-auto flex-1">
            {allNotifications.length === 0 ? (
              stored.error ? null : (
                <div className="px-3 py-6 text-center text-sm text-muted-foreground">
                  {prefs.enabled
                    ? 'No notifications'
                    : 'Notifications are switched off in Settings'}
                </div>
              )
            ) : (
              allNotifications.map((n) => (
                <div
                  key={n.key}
                  className={`w-full px-3 py-2 border-b last:border-0 flex gap-2 ${
                    n.read ? 'opacity-60' : ''
                  }`}
                >
                  <button
                    onClick={() => {
                      markAsRead(n);
                    }}
                    className="flex gap-2 flex-1 min-w-0 text-left hover:bg-muted/30 transition-colors rounded-sm"
                  >
                    {iconForType(n.type)}
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between">
                        <p
                          className={`text-xs font-medium truncate ${n.read ? '' : 'text-foreground'}`}
                        >
                          {n.title}
                        </p>
                        {!n.read && (
                          <span className="w-1.5 h-1.5 bg-primary rounded-full shrink-0 ml-1" />
                        )}
                      </div>
                      <p className="text-xs text-muted-foreground truncate">{n.message}</p>
                      <p className="text-[10px] text-muted-foreground mt-0.5">
                        {formatTime(n.timestamp)}
                      </p>
                    </div>
                  </button>
                  <button
                    onClick={() => {
                      removeItem(n);
                    }}
                    className="btn-ghost p-1 text-muted-foreground hover:text-destructive shrink-0 self-start mt-0.5"
                    aria-label={`Dismiss: ${n.title}`}
                    title="Dismiss"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}
