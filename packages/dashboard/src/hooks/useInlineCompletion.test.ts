// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useInlineCompletion } from './useInlineCompletion';

interface Token {
  isCancellationRequested: boolean;
  onCancellationRequested: (listener: () => void) => void;
}
interface Provider {
  provideInlineCompletions: (
    model: unknown,
    position: unknown,
    context: unknown,
    token: Token
  ) => Promise<{ items: unknown[] }>;
}

describe('useInlineCompletion', () => {
  it('answers with no suggestion when the next key cancels the request', async () => {
    let provider!: Provider;
    const monaco = {
      languages: {
        registerInlineCompletionsProvider: (_languages: string, registered: Provider) => {
          provider = registered;
          return { dispose: vi.fn() };
        },
      },
    };
    const { result } = renderHook(() => useInlineCompletion({ enabled: true }));
    result.current.bindEditor({} as never, monaco as never);

    let cancel!: () => void;
    const token: Token = {
      isCancellationRequested: false,
      onCancellationRequested: (listener) => {
        cancel = () => {
          token.isCancellationRequested = true;
          listener();
        };
      },
    };
    const answer = provider.provideInlineCompletions({}, {}, {}, token);
    cancel();
    await expect(answer).resolves.toEqual({ items: [] });
  });
});
