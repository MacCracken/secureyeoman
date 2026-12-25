import { useCallback, useMemo, useSyncExternalStore } from 'react';

const STORAGE_KEY = 'friday_notification_prefs';

export interface NotificationPrefs {
  enabled: boolean;
  sound: boolean;
  eventTypes: string[];
}

/** The kinds of notification that can be switched off one by one. */
export const NOTIFICATION_TYPES = [
  { value: 'security', label: 'Security events' },
  { value: 'task_completed', label: 'Task completions' },
  { value: 'task_failed', label: 'Task failures' },
  { value: 'rate_limit', label: 'Rate limit hits' },
  { value: 'auth_failure', label: 'Authentication failures' },
];

const DEFAULT_PREFS: NotificationPrefs = {
  enabled: true,
  sound: false,
  eventTypes: ['security', 'task_completed', 'task_failed'],
};

const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  // Fired for changes made in other tabs only
  window.addEventListener('storage', listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', listener);
  };
}

function parse(stored: string | null): NotificationPrefs {
  try {
    return { ...DEFAULT_PREFS, ...(JSON.parse(stored ?? '{}') as Partial<NotificationPrefs>) };
  } catch {
    return DEFAULT_PREFS;
  }
}

/** Whether notifications of this type are wanted. A type without a switch follows the main one. */
export function wantsNotification(prefs: NotificationPrefs, type: string): boolean {
  return (
    prefs.enabled &&
    (prefs.eventTypes.includes(type) || !NOTIFICATION_TYPES.some((t) => t.value === type))
  );
}

/** The user's notification settings, kept in this browser. */
export function useNotificationPrefs() {
  const stored = useSyncExternalStore(subscribe, () => localStorage.getItem(STORAGE_KEY));
  const prefs = useMemo(() => parse(stored), [stored]);

  const update = useCallback((change: (prefs: NotificationPrefs) => NotificationPrefs) => {
    const next = change(parse(localStorage.getItem(STORAGE_KEY)));
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    listeners.forEach((listener) => {
      listener();
    });
  }, []);

  return [prefs, update] as const;
}
