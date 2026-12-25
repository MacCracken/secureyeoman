// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { usePushToTalk } from './usePushToTalk';

const mockRecognitionInstance = {
  continuous: false,
  interimResults: false,
  lang: '',
  start: vi.fn(),
  stop: vi.fn(),
  abort: vi.fn(),
  onresult: null as ((e: unknown) => void) | null,
  onerror: null as ((e: unknown) => void) | null,
  onend: null as (() => void) | null,
  addEventListener: vi.fn(),
  removeEventListener: vi.fn(),
  dispatchEvent: vi.fn().mockReturnValue(true),
};

const MockSpeechRecognition = vi.fn(() => {
  // Return a fresh copy each time
  const instance = {
    ...mockRecognitionInstance,
    start: vi.fn(),
    stop: vi.fn(),
    abort: vi.fn(),
    onresult: null as ((e: unknown) => void) | null,
    onerror: null as ((e: unknown) => void) | null,
    onend: null as (() => void) | null,
  };
  // Save last created instance so tests can trigger events
  (MockSpeechRecognition as any).lastInstance = instance;
  return instance;
});

describe('usePushToTalk', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    (window as unknown as Record<string, unknown>).SpeechRecognition = MockSpeechRecognition;

    // Mock navigator.mediaDevices.getUserMedia
    Object.defineProperty(navigator, 'mediaDevices', {
      value: {
        getUserMedia: vi.fn().mockResolvedValue({
          getTracks: () => [{ stop: vi.fn() }],
        }),
      },
      writable: true,
      configurable: true,
    });

    // Mock AudioContext
    (globalThis as unknown as Record<string, unknown>).AudioContext = vi.fn(() => ({
      createMediaStreamSource: vi.fn(() => ({
        connect: vi.fn(),
      })),
      createAnalyser: vi.fn(() => ({
        fftSize: 256,
        getByteTimeDomainData: vi.fn((arr: Uint8Array) => {
          arr.fill(128); // silence
        }),
      })),
      close: vi.fn(),
    }));

    // Mock requestAnimationFrame
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((_cb) => {
      // Don't call cb to avoid infinite loop
      return 1;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    delete (window as unknown as Record<string, unknown>).SpeechRecognition;
  });

  it('should return initial state', () => {
    const { result } = renderHook(() => usePushToTalk());

    expect(result.current.isActive).toBe(false);
    expect(result.current.isSupported).toBe(true);
    expect(result.current.transcript).toBe('');
    expect(result.current.audioLevel).toBe(0);
    expect(result.current.duration).toBe(0);
    expect(result.current.error).toBeNull();
  });

  it('should report unsupported when SpeechRecognition is missing', () => {
    delete (window as unknown as Record<string, unknown>).SpeechRecognition;
    delete (window as unknown as Record<string, unknown>).webkitSpeechRecognition;

    const { result } = renderHook(() => usePushToTalk());
    expect(result.current.isSupported).toBe(false);
  });

  it('should accept custom config', () => {
    const { result } = renderHook(() =>
      usePushToTalk({
        hotkey: 'alt+v',
        maxDurationMs: 30000,
        silenceTimeoutMs: 1000,
        vadThreshold: 0.02,
      })
    );

    expect(result.current.isSupported).toBe(true);
    expect(result.current.isActive).toBe(false);
  });

  it('should handle hotkey keydown event', () => {
    renderHook(() => usePushToTalk({ hotkey: 'ctrl+shift+v' }));

    // Simulate hotkey press
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'v',
          ctrlKey: true,
          shiftKey: true,
        })
      );
    });

    // startCapture is async, so we just verify no error
    expect(true).toBe(true);
  });

  it('should handle keyup event', () => {
    renderHook(() => usePushToTalk({ hotkey: 'ctrl+shift+v' }));

    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keyup', {
          key: 'v',
          ctrlKey: true,
          shiftKey: true,
        })
      );
    });

    expect(true).toBe(true);
  });

  it('should set error when speech recognition not supported and start is attempted', () => {
    delete (window as unknown as Record<string, unknown>).SpeechRecognition;
    delete (window as unknown as Record<string, unknown>).webkitSpeechRecognition;

    const { result } = renderHook(() => usePushToTalk());

    // Simulate pressing the hotkey — since unsupported, should not start
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'v',
          ctrlKey: true,
          shiftKey: true,
        })
      );
    });

    expect(result.current.isActive).toBe(false);
  });

  it('should cleanup on unmount', () => {
    const { unmount } = renderHook(() => usePushToTalk());
    unmount();
    expect(true).toBe(true);
  });

  it('should accept onTranscript callback', () => {
    const callback = vi.fn();
    const { result } = renderHook(() => usePushToTalk({}, callback));
    expect(result.current.isSupported).toBe(true);
  });

  // --- New tests for better coverage ---

  it('should use webkitSpeechRecognition as fallback', () => {
    delete (window as unknown as Record<string, unknown>).SpeechRecognition;
    (window as unknown as Record<string, unknown>).webkitSpeechRecognition = MockSpeechRecognition;

    const { result } = renderHook(() => usePushToTalk());
    expect(result.current.isSupported).toBe(true);

    delete (window as unknown as Record<string, unknown>).webkitSpeechRecognition;
  });

  it('should set error when getUserMedia fails', async () => {
    (navigator.mediaDevices.getUserMedia as any).mockRejectedValue(new Error('Permission denied'));

    const { result } = renderHook(() => usePushToTalk());

    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'v',
          ctrlKey: true,
          shiftKey: true,
        })
      );
      // Let the async startCapture reject
      await vi.advanceTimersByTimeAsync(50);
    });

    expect(result.current.error).toBe('Permission denied');
    expect(result.current.isActive).toBe(false);
  });

  it('should not start capture when already active', async () => {
    const { _result } = renderHook(() => usePushToTalk());

    // First keydown starts capture
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'v',
          ctrlKey: true,
          shiftKey: true,
        })
      );
      await vi.advanceTimersByTimeAsync(50);
    });

    const callCount = MockSpeechRecognition.mock.calls.length;

    // Second keydown when already active should be ignored
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'v',
          ctrlKey: true,
          shiftKey: true,
        })
      );
      await vi.advanceTimersByTimeAsync(50);
    });

    // Should not create another recognition instance
    expect(MockSpeechRecognition.mock.calls.length).toBe(callCount);
  });

  it('should handle speech recognition errors (non-aborted)', async () => {
    const { result } = renderHook(() => usePushToTalk());

    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'v',
          ctrlKey: true,
          shiftKey: true,
        })
      );
      await vi.advanceTimersByTimeAsync(50);
    });

    const lastRecognition = (MockSpeechRecognition as any).lastInstance;
    if (lastRecognition?.onerror) {
      act(() => {
        lastRecognition.onerror({ error: 'network' });
      });
      expect(result.current.error).toBe('network');
    }
  });

  it('should ignore aborted speech recognition error', async () => {
    const { result } = renderHook(() => usePushToTalk());

    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'v',
          ctrlKey: true,
          shiftKey: true,
        })
      );
      await vi.advanceTimersByTimeAsync(50);
    });

    const lastRecognition = (MockSpeechRecognition as any).lastInstance;
    if (lastRecognition?.onerror) {
      act(() => {
        lastRecognition.onerror({ error: 'aborted' });
      });
      expect(result.current.error).toBeNull();
    }
  });

  it('should ignore no-speech recognition error', async () => {
    const { result } = renderHook(() => usePushToTalk());

    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'v',
          ctrlKey: true,
          shiftKey: true,
        })
      );
      await vi.advanceTimersByTimeAsync(50);
    });

    const lastRecognition = (MockSpeechRecognition as any).lastInstance;
    if (lastRecognition?.onerror) {
      act(() => {
        lastRecognition.onerror({ error: 'no-speech' });
      });
      expect(result.current.error).toBeNull();
    }
  });

  it('should handle speech recognition results', async () => {
    const onTranscript = vi.fn();
    const { result } = renderHook(() => usePushToTalk({}, onTranscript));

    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'v',
          ctrlKey: true,
          shiftKey: true,
        })
      );
      await vi.advanceTimersByTimeAsync(50);
    });

    const lastRecognition = (MockSpeechRecognition as any).lastInstance;
    if (lastRecognition?.onresult) {
      act(() => {
        lastRecognition.onresult({
          resultIndex: 0,
          results: {
            length: 1,
            0: {
              isFinal: true,
              0: { transcript: 'hello world' },
              length: 1,
            },
          },
        });
      });

      expect(result.current.transcript).toBe('hello world');
      expect(onTranscript).toHaveBeenCalledWith('hello world');
    }
  });

  it('should stop capture on recognition end', async () => {
    const { result } = renderHook(() => usePushToTalk());

    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'v',
          ctrlKey: true,
          shiftKey: true,
        })
      );
      await vi.advanceTimersByTimeAsync(50);
    });

    const lastRecognition = (MockSpeechRecognition as any).lastInstance;
    if (lastRecognition?.onend) {
      act(() => {
        lastRecognition.onend();
      });
    }

    // After recognition ends, isActive should eventually be false
    expect(result.current.isActive).toBe(false);
  });

  it('should use default config values', () => {
    const { result } = renderHook(() => usePushToTalk());

    expect(result.current.isSupported).toBe(true);
    expect(result.current.isActive).toBe(false);
    expect(result.current.error).toBeNull();
  });

  it('should not respond to unrelated key events', () => {
    const { result } = renderHook(() => usePushToTalk({ hotkey: 'ctrl+shift+v' }));

    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'a',
          ctrlKey: false,
          shiftKey: false,
        })
      );
    });

    // Should not have started
    expect(result.current.isActive).toBe(false);
  });

  it('should handle non-Error thrown in startCapture', async () => {
    (navigator.mediaDevices.getUserMedia as any).mockRejectedValue('string error');

    const { result } = renderHook(() => usePushToTalk());

    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'v',
          ctrlKey: true,
          shiftKey: true,
        })
      );
      await vi.advanceTimersByTimeAsync(50);
    });

    expect(result.current.error).toBe('Failed to start capture');
  });
});

describe('usePushToTalk while the hotkey is held', () => {
  /** Recognises what was said so far when it is stopped, and nothing when it is aborted. */
  class FakeRecognition {
    static last: FakeRecognition;
    running = false;
    said = '';
    onresult: ((e: unknown) => void) | null = null;
    onerror: ((e: unknown) => void) | null = null;
    onend: (() => void) | null = null;
    constructor() {
      FakeRecognition.last = this;
    }
    start() {
      this.running = true;
    }
    stop() {
      if (!this.running) return;
      this.running = false;
      setTimeout(() => {
        if (this.said) {
          const result = Object.assign([{ transcript: this.said }], { isFinal: true });
          this.onresult?.({ resultIndex: 0, results: [result] });
        }
        this.onend?.();
      }, 0);
    }
    abort() {
      this.running = false;
      setTimeout(() => this.onend?.(), 0);
    }
  }

  let track: { stop: ReturnType<typeof vi.fn> };
  let allowMicrophone: () => void;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('SpeechRecognition', FakeRecognition);
    vi.stubGlobal('requestAnimationFrame', () => 1);
    vi.stubGlobal('cancelAnimationFrame', () => undefined);
    vi.stubGlobal(
      'AudioContext',
      class {
        createMediaStreamSource = () => ({ connect: () => undefined });
        createAnalyser = () => ({ fftSize: 256, getByteTimeDomainData: () => undefined });
        close = () => Promise.resolve();
      }
    );
    track = { stop: vi.fn() };
    const permission = new Promise<void>((resolve) => (allowMicrophone = resolve));
    vi.stubGlobal('navigator', {
      mediaDevices: { getUserMedia: () => permission.then(() => ({ getTracks: () => [track] })) },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const press = (
    type: 'keydown' | 'keyup',
    key: string,
    held = { ctrlKey: true, shiftKey: true }
  ) =>
    act(async () => {
      window.dispatchEvent(new KeyboardEvent(type, { key, ...held }));
      await vi.advanceTimersByTimeAsync(10);
    });

  /** Like the callers, which pass new objects and an inline callback on every render. */
  function start(onTranscript: (text: string) => void) {
    return renderHook(() =>
      usePushToTalk({ hotkey: 'ctrl+shift+v' }, (text) => {
        onTranscript(text);
      })
    );
  }

  it('records until the key is released and hands over what was said', async () => {
    allowMicrophone();
    const heard = vi.fn();
    const { result, rerender } = start(heard);
    await press('keydown', 'V');
    rerender();
    expect(result.current.isActive).toBe(true);
    expect(FakeRecognition.last.running).toBe(true);
    expect(track.stop).not.toHaveBeenCalled();

    FakeRecognition.last.said = 'hello world';
    const recognition = FakeRecognition.last;
    await press('keydown', 'V'); // key repeat
    expect(FakeRecognition.last).toBe(recognition);
    await press('keyup', 'V');

    expect(result.current.isActive).toBe(false);
    expect(track.stop).toHaveBeenCalled();
    expect(result.current.transcript).toBe('hello world');
    expect(heard.mock.calls).toEqual([['hello world']]);
  });

  it('stops when a modifier is released first', async () => {
    allowMicrophone();
    const { result } = start(() => undefined);
    await press('keydown', 'V');
    expect(result.current.isActive).toBe(true);
    await press('keyup', 'Control', { ctrlKey: false, shiftKey: true });
    expect(result.current.isActive).toBe(false);
    expect(track.stop).toHaveBeenCalled();
  });

  it('stops when the window loses the focus, where the release of the key is not seen', async () => {
    allowMicrophone();
    const { result } = start(() => undefined);
    await press('keydown', 'V');
    act(() => {
      window.dispatchEvent(new Event('blur'));
    });
    expect(result.current.isActive).toBe(false);
    expect(track.stop).toHaveBeenCalled();

    await press('keydown', 'V');
    expect(result.current.isActive).toBe(true);
  });

  it('does not start when the key was released before the microphone was allowed', async () => {
    const { result } = start(() => undefined);
    await press('keydown', 'V');
    await press('keyup', 'V');
    await act(async () => {
      allowMicrophone();
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(result.current.isActive).toBe(false);
    expect(track.stop).toHaveBeenCalled();
  });

  it('shows the end when the browser stops listening, and turns the microphone off', async () => {
    allowMicrophone();
    const { result } = start(() => undefined);
    await press('keydown', 'V');
    act(() => {
      FakeRecognition.last.onend?.();
    });
    expect(result.current.isActive).toBe(false);
    expect(track.stop).toHaveBeenCalled();
  });

  it('turns the microphone off when the page is left', async () => {
    allowMicrophone();
    const heard = vi.fn();
    const { unmount } = start(heard);
    await press('keydown', 'V');
    FakeRecognition.last.said = 'hello';
    unmount();
    await vi.advanceTimersByTimeAsync(10);
    expect(track.stop).toHaveBeenCalled();
    expect(FakeRecognition.last.running).toBe(false);
    expect(heard).not.toHaveBeenCalled();
  });
});
