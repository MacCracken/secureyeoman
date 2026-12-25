import { useRef } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { createIntegration, startIntegration, updateIntegration } from '../../api/client';

export interface NewIntegration {
  platform: string;
  displayName: string;
  config: Record<string, unknown>;
}

/**
 * Store an integration and start it, which is when the server checks the credentials. If it
 * refuses them the integration is there already, so the next attempt corrects that one instead of
 * adding a second.
 */
export function useConnectIntegration(onConnected: () => void) {
  const queryClient = useQueryClient();
  // What the open form has stored so far. A new object per form, so that a late answer to one
  // that was closed changes neither the next form nor the integration it stores.
  const form = useRef<{ id?: string }>({});

  const mutation = useMutation({
    mutationFn: async ({ platform, displayName, config }: NewIntegration) => {
      const target = form.current;
      if (target.id) {
        try {
          await updateIntegration(target.id, { displayName, enabled: true, config });
        } catch (err) {
          // Deleted from the list meanwhile: store it again
          if ((err as { status?: number }).status !== 404) throw err;
          target.id = undefined;
        }
      }
      target.id ??= (await createIntegration({ platform, displayName, enabled: true, config })).id;
      await startIntegration(target.id);
      return target;
    },
    onSuccess: (target) => {
      if (form.current !== target) return;
      form.current = {};
      onConnected();
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['integrations'] }),
  });

  return {
    connect: mutation.mutate,
    isConnecting: mutation.isPending,
    error: mutation.error,
    /** Forget the last attempt, e.g. because the form was closed. */
    reset: () => {
      form.current = {};
      mutation.reset();
    },
  };
}
