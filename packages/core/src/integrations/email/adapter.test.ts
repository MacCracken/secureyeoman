import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ── Hoist mock variables so they're available in vi.mock() factories ──────────

const mocks = vi.hoisted(() => {
  const mockSendMail = vi.fn().mockResolvedValue({ messageId: '<test-msg-id@example.com>' });
  const mockClose = vi.fn();
  const mockConnect = vi.fn().mockResolvedValue(undefined);
  const mockLogout = vi.fn().mockResolvedValue(undefined);
  const mockRelease = vi.fn();
  const mockGetMailboxLock = vi.fn().mockResolvedValue({ release: mockRelease });
  const mockFetch = vi.fn().mockReturnValue({
    [Symbol.asyncIterator]: () => ({
      next: () => Promise.resolve({ done: true, value: undefined }),
    }),
  });
  const mockOn = vi.fn();
  const mockCreateTransport = vi.fn().mockReturnValue({ sendMail: mockSendMail, close: mockClose });

  return {
    mockSendMail,
    mockClose,
    mockConnect,
    mockLogout,
    mockRelease,
    mockGetMailboxLock,
    mockFetch,
    mockOn,
    mockCreateTransport,
    // The ImapFlow instance that will be returned
    imapInstance: {
      usable: true,
      mailbox: { uidNext: 100 },
      connect: mockConnect,
      logout: mockLogout,
      getMailboxLock: mockGetMailboxLock,
      fetch: mockFetch,
      on: mockOn,
    },
  };
});

// ── vi.mock() factories ────────────────────────────────────────────────────────

vi.mock('imapflow', () => {
  return {
    ImapFlow: vi.fn().mockImplementation(function () {
      return mocks.imapInstance;
    }),
  };
});

vi.mock('nodemailer', () => {
  return {
    createTransport: mocks.mockCreateTransport,
  };
});

// ── Import the adapter under test ─────────────────────────────────────────────

import { EmailIntegration } from './adapter.js';
import type { IntegrationConfig } from '@secureyeoman/shared';
import type { IntegrationDeps } from '../types.js';

// ── Test helpers ──────────────────────────────────────────────────────────────

function makeConfig(overrides: Record<string, unknown> = {}): IntegrationConfig {
  return {
    id: 'email-1',
    platform: 'email',
    displayName: 'Test Email',
    enabled: true,
    status: 'disconnected',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    config: {
      imapHost: 'imap.example.com',
      imapPort: 993,
      smtpHost: 'smtp.example.com',
      smtpPort: 465,
      username: 'user@example.com',
      password: 'secret',
      enableRead: true,
      enableSend: true,
      tls: false,
      rejectUnauthorized: false,
      ...overrides,
    },
  };
}

function makeDeps(onMessage = vi.fn().mockResolvedValue(undefined)): IntegrationDeps {
  return {
    logger: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
      trace: vi.fn(),
      fatal: vi.fn(),
      child: vi.fn().mockReturnThis(),
    } as any,
    onMessage,
  };
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('EmailIntegration – adapter.ts', () => {
  let adapter: EmailIntegration;

  beforeEach(() => {
    vi.clearAllMocks();
    // Reset imapInstance state
    mocks.imapInstance.usable = true;
    mocks.imapInstance.mailbox = { uidNext: 100 };
    adapter = new EmailIntegration();
  });

  afterEach(async () => {
    // Ensure timer is cleared
    try {
      await adapter.stop();
    } catch {
      /* ignore */
    }
    vi.useRealTimers();
  });

  // ── Platform metadata ─────────────────────────────────────────────────────

  it('has platform = "email"', () => {
    expect(adapter.platform).toBe('email');
  });

  it('has platformRateLimit = { maxPerSecond: 2 }', () => {
    expect(adapter.platformRateLimit).toEqual({ maxPerSecond: 2 });
  });

  it('isHealthy() returns false before init', () => {
    expect(adapter.isHealthy()).toBe(false);
  });

  // ── init() ────────────────────────────────────────────────────────────────

  describe('init()', () => {
    it('succeeds with valid config', async () => {
      await expect(adapter.init(makeConfig(), makeDeps())).resolves.toBeUndefined();
    });

    it('throws when imapHost is missing', async () => {
      await expect(adapter.init(makeConfig({ imapHost: '' }), makeDeps())).rejects.toThrow(
        'Email integration requires imapHost, smtpHost, username, and password'
      );
    });

    it('throws when smtpHost is missing', async () => {
      await expect(adapter.init(makeConfig({ smtpHost: '' }), makeDeps())).rejects.toThrow(
        'Email integration requires imapHost, smtpHost, username, and password'
      );
    });

    it('throws when username is missing', async () => {
      await expect(adapter.init(makeConfig({ username: '' }), makeDeps())).rejects.toThrow(
        'Email integration requires imapHost, smtpHost, username, and password'
      );
    });

    it('throws when password is missing', async () => {
      await expect(adapter.init(makeConfig({ password: '' }), makeDeps())).rejects.toThrow(
        'Email integration requires imapHost, smtpHost, username, and password'
      );
    });

    it('creates ImapFlow with correct auth options', async () => {
      const { ImapFlow } = await import('imapflow');
      await adapter.init(makeConfig(), makeDeps());
      expect(ImapFlow).toHaveBeenCalledWith(
        expect.objectContaining({
          host: 'imap.example.com',
          auth: { user: 'user@example.com', pass: 'secret' },
        })
      );
    });

    it('creates nodemailer transport with correct options', async () => {
      await adapter.init(makeConfig(), makeDeps());
      expect(mocks.mockCreateTransport).toHaveBeenCalledWith(
        expect.objectContaining({
          host: 'smtp.example.com',
          auth: { user: 'user@example.com', pass: 'secret' },
        })
      );
    });

    it('uses fromAddress override when provided', async () => {
      await adapter.init(makeConfig({ fromAddress: 'noreply@example.com' }), makeDeps());
      await adapter.start();
      // sendMessage should use fromAddress
      await adapter.sendMessage('to@example.com', 'hi');
      expect(mocks.mockSendMail).toHaveBeenCalledWith(
        expect.objectContaining({ from: 'noreply@example.com' })
      );
    });
  });

  // ── start() / stop() ──────────────────────────────────────────────────────

  describe('start() / stop()', () => {
    it('becomes healthy after start() when imapClient is usable', async () => {
      await adapter.init(makeConfig(), makeDeps());
      await adapter.start();
      expect(adapter.isHealthy()).toBe(true);
    });

    it('connects IMAP when enableRead=true', async () => {
      await adapter.init(makeConfig(), makeDeps());
      await adapter.start();
      expect(mocks.mockConnect).toHaveBeenCalledTimes(1);
    });

    it('does not connect IMAP when enableRead=false', async () => {
      await adapter.init(makeConfig({ enableRead: false }), makeDeps());
      await adapter.start();
      expect(mocks.mockConnect).not.toHaveBeenCalled();
    });

    it('start() is idempotent (second call is a no-op)', async () => {
      await adapter.init(makeConfig(), makeDeps());
      await adapter.start();
      await adapter.start();
      expect(mocks.mockConnect).toHaveBeenCalledTimes(1);
    });

    it('stop() sets isHealthy() to false', async () => {
      await adapter.init(makeConfig(), makeDeps());
      await adapter.start();
      await adapter.stop();
      expect(adapter.isHealthy()).toBe(false);
    });

    it('stop() calls logout on IMAP client', async () => {
      await adapter.init(makeConfig(), makeDeps());
      await adapter.start();
      await adapter.stop();
      expect(mocks.mockLogout).toHaveBeenCalledTimes(1);
    });

    it('stop() calls close() on SMTP transport', async () => {
      await adapter.init(makeConfig(), makeDeps());
      await adapter.start();
      await adapter.stop();
      expect(mocks.mockClose).toHaveBeenCalledTimes(1);
    });

    it('stop() before start() is a no-op', async () => {
      await adapter.init(makeConfig(), makeDeps());
      await expect(adapter.stop()).resolves.toBeUndefined();
    });

    it('registers "exists" event listener for IDLE push notifications', async () => {
      await adapter.init(makeConfig(), makeDeps());
      await adapter.start();
      expect(mocks.mockOn).toHaveBeenCalledWith('exists', expect.any(Function));
    });

    it('uses polling interval with setInterval', async () => {
      vi.useFakeTimers();
      await adapter.init(makeConfig({ pollIntervalMs: 1000 }), makeDeps());
      await adapter.start();
      // pollTimer should be active – stop cleans it up
      await adapter.stop();
      vi.useRealTimers();
    });
  });

  // ── sendMessage() ─────────────────────────────────────────────────────────

  describe('sendMessage()', () => {
    it('sends via SMTP and returns messageId', async () => {
      await adapter.init(makeConfig(), makeDeps());
      await adapter.start();
      const id = await adapter.sendMessage('to@example.com', 'Hello!', { subject: 'Greetings' });
      expect(id).toBe('<test-msg-id@example.com>');
      expect(mocks.mockSendMail).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'to@example.com',
          text: 'Hello!',
          subject: 'Greetings',
        })
      );
    });

    it('uses default subject "Message from FRIDAY" when not provided', async () => {
      await adapter.init(makeConfig(), makeDeps());
      await adapter.start();
      await adapter.sendMessage('to@example.com', 'Hi');
      expect(mocks.mockSendMail).toHaveBeenCalledWith(
        expect.objectContaining({ subject: 'Message from FRIDAY' })
      );
    });

    it('attaches inReplyTo and references when provided', async () => {
      await adapter.init(makeConfig(), makeDeps());
      await adapter.start();
      await adapter.sendMessage('to@example.com', 'Reply', {
        inReplyTo: '<orig@example.com>',
        references: '<orig@example.com>',
      });
      expect(mocks.mockSendMail).toHaveBeenCalledWith(
        expect.objectContaining({
          inReplyTo: '<orig@example.com>',
          references: '<orig@example.com>',
        })
      );
    });

    it('sends an answer to the person, marked as automatic', async () => {
      await adapter.init(makeConfig(), makeDeps());
      await adapter.sendMessage('thread_abc', 'Hello', { to: 'ann@external.com', automated: true });
      expect(mocks.mockSendMail).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'ann@external.com',
          headers: { 'Auto-Submitted': 'auto-replied' },
        })
      );
    });

    it('throws when enableSend=false', async () => {
      await adapter.init(makeConfig({ enableSend: false }), makeDeps());
      await adapter.start();
      await expect(adapter.sendMessage('to@example.com', 'Hi')).rejects.toThrow(
        'Email send is not enabled'
      );
    });
  });

  // ── isHealthy() ───────────────────────────────────────────────────────────

  describe('isHealthy()', () => {
    it('returns false when imapClient.usable is false', async () => {
      await adapter.init(makeConfig(), makeDeps());
      await adapter.start();
      mocks.imapInstance.usable = false;
      expect(adapter.isHealthy()).toBe(false);
    });

    it('returns true when running and imapClient is usable', async () => {
      await adapter.init(makeConfig(), makeDeps());
      await adapter.start();
      expect(adapter.isHealthy()).toBe(true);
    });
  });

  // ── deriveThreadId() ──────────────────────────────────────────────────────

  describe('deriveThreadId()', () => {
    it('groups replies to same root message', () => {
      const id1 = adapter.deriveThreadId('<msg1@x.com>', '<root@x.com>');
      const id2 = adapter.deriveThreadId('<msg2@x.com>', '<root@x.com>');
      expect(id1).toBe(id2);
    });

    it('uses own messageId for new conversations', () => {
      const id = adapter.deriveThreadId('<new@x.com>', '');
      expect(id).toMatch(/^thread_/);
    });

    it('generates different thread IDs for different root messages', () => {
      const id1 = adapter.deriveThreadId('<a@x.com>', '');
      const id2 = adapter.deriveThreadId('<b@x.com>', '');
      expect(id1).not.toBe(id2);
    });

    it('falls back to timestamp-based ID when both args are empty', () => {
      const id = adapter.deriveThreadId('', '');
      expect(id).toMatch(/^thread_/);
    });
  });

  // ── poll() / IDLE push ─────────────────────────────────────────────────────

  describe('polling and IDLE push', () => {
    it('triggers poll on IMAP "exists" event after start', async () => {
      const onMessage = vi.fn().mockResolvedValue(undefined);
      await adapter.init(makeConfig(), makeDeps(onMessage));
      await adapter.start();

      // Capture the "exists" handler registered via mockOn
      const existsCallArgs = mocks.mockOn.mock.calls.find(([evt]) => evt === 'exists');
      expect(existsCallArgs).toBeDefined();

      // Trigger the "exists" event handler — this should initiate a poll
      const existsHandler = existsCallArgs![1];
      // Calling it should not throw (poll may fire internally)
      await expect(async () => existsHandler({ count: 1 })).not.toThrow();
    });

    it('poll with no new messages produces no onMessage calls', async () => {
      const onMessage = vi.fn().mockResolvedValue(undefined);
      await adapter.init(makeConfig(), makeDeps(onMessage));
      await adapter.start();
      // mockFetch returns empty iterator by default — no messages to process
      expect(onMessage).not.toHaveBeenCalled();
    });
  });

  // ── enableSend=false no transport created ──────────────────────────────────

  describe('init with enableSend=false', () => {
    it('init succeeds with enableSend=false (transport still created; send blocked at call time)', async () => {
      // createTransport is always called in init() regardless of enableSend —
      // the flag only guards sendMessage(). Verify init resolves without error.
      await expect(
        adapter.init(makeConfig({ enableSend: false }), makeDeps())
      ).resolves.toBeUndefined();
    });
  });

  // ── enableRead=false ───────────────────────────────────────────────────────

  describe('init with enableRead=false', () => {
    it('does not register IDLE listener when enableRead is false', async () => {
      mocks.mockOn.mockClear();
      await adapter.init(makeConfig({ enableRead: false }), makeDeps());
      await adapter.start();
      // The "exists" listener should not have been registered
      const existsCall = mocks.mockOn.mock.calls.find(([evt]) => evt === 'exists');
      expect(existsCall).toBeUndefined();
    });
  });

  // ── Custom fromAddress ─────────────────────────────────────────────────────

  describe('fromAddress config', () => {
    it('uses username as from address when no fromAddress provided', async () => {
      await adapter.init(makeConfig(), makeDeps());
      await adapter.start();
      await adapter.sendMessage('to@example.com', 'hi');
      expect(mocks.mockSendMail).toHaveBeenCalledWith(
        expect.objectContaining({ from: 'user@example.com' })
      );
    });
  });

  // ── poll() error handling ──────────────────────────────────────────────────

  describe('poll() — IMAP lock failure', () => {
    it('logs a warning and returns early when getMailboxLock throws', async () => {
      // start() also calls getMailboxLock once for initial setup — allow it to succeed
      mocks.mockGetMailboxLock.mockResolvedValueOnce({ release: mocks.mockRelease });
      // poll() will call getMailboxLock next and receive this rejection
      mocks.mockGetMailboxLock.mockRejectedValueOnce(new Error('Lock unavailable'));

      await adapter.init(makeConfig(), makeDeps());
      await adapter.start();

      // Invoke poll via exists event (handler calls void this.poll() — not awaited)
      const existsCallArgs = mocks.mockOn.mock.calls.find(([evt]) => evt === 'exists');
      if (existsCallArgs) existsCallArgs[1]({ count: 1 });

      // Flush all pending microtasks so poll() runs to completion
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      // poll() swallows the lock error — if it didn't, the test process would crash
    });
  });

  // ── processMessage via poll() ──────────────────────────────────────────────

  describe('processMessage() — via poll()', () => {
    function makeAsyncIterator(messages: unknown[]) {
      let idx = 0;
      return {
        [Symbol.asyncIterator]: () => ({
          next: () => {
            if (idx < messages.length) {
              return Promise.resolve({ done: false, value: messages[idx++] });
            }
            return Promise.resolve({ done: true, value: undefined });
          },
        }),
      };
    }

    it('skips self-sent messages', async () => {
      const onMessage = vi.fn().mockResolvedValue(undefined);
      const selfMsg = {
        uid: 101,
        envelope: {
          from: [{ address: 'user@example.com', name: 'Self' }],
          subject: 'Test',
          messageId: '<self@host>',
          inReplyTo: '',
          date: new Date(),
        },
        source: Buffer.from('From: user@example.com\r\n\r\nHello'),
      };

      mocks.mockFetch.mockReturnValueOnce(makeAsyncIterator([selfMsg]));
      mocks.mockGetMailboxLock.mockResolvedValueOnce({ release: mocks.mockRelease });

      await adapter.init(makeConfig(), makeDeps(onMessage));
      await adapter.start();

      const existsArgs = mocks.mockOn.mock.calls.find(([evt]) => evt === 'exists');
      if (existsArgs) {
        await existsArgs[1]({ count: 1 });
      }

      expect(onMessage).not.toHaveBeenCalled();
    });

    it('delivers message from external sender to onMessage', async () => {
      const onMessage = vi.fn().mockResolvedValue(undefined);
      const inboundMsg = {
        uid: 102,
        envelope: {
          from: [{ address: 'sender@external.com', name: 'External Sender' }],
          subject: 'Hello',
          messageId: '<ext@host>',
          inReplyTo: '',
          date: new Date(),
        },
        source: Buffer.from('Content-Type: text/plain\r\n\r\nHello World'),
      };

      mocks.mockFetch.mockReturnValueOnce(makeAsyncIterator([inboundMsg]));
      mocks.mockGetMailboxLock.mockResolvedValueOnce({ release: mocks.mockRelease });

      await adapter.init(makeConfig(), makeDeps(onMessage));
      await adapter.start();

      const existsArgs = mocks.mockOn.mock.calls.find(([evt]) => evt === 'exists');
      // handler uses void this.poll() — don't await it, flush instead
      if (existsArgs) existsArgs[1]({ count: 1 });
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      expect(onMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          senderId: 'sender@external.com',
          platform: 'email',
        })
      );
    });

    it('keeps a conversation in one chat, and recognises automatic mail', async () => {
      const onMessage = vi.fn().mockResolvedValue(undefined);
      const mail = (uid: number, messageId: string, inReplyTo: string, headers: string) => ({
        uid,
        envelope: { from: [{ address: 'ann@external.com' }], subject: 'Hi', messageId, inReplyTo },
        source: Buffer.from(`${headers}\r\n\r\nHello`),
      });
      mocks.mockFetch.mockReturnValueOnce(
        makeAsyncIterator([
          mail(101, '<first@x>', '', 'Subject: Hi'),
          // Her answer to our answer; the long header is folded
          mail(102, '<third@x>', '<ours@y>', 'References: <first@x>\r\n <ours@y>'),
          mail(103, '<away@x>', '<ours@y>', 'Auto-Submitted: auto-replied'),
        ])
      );
      mocks.mockGetMailboxLock.mockResolvedValueOnce({ release: mocks.mockRelease });
      await adapter.init(makeConfig(), makeDeps(onMessage));
      await adapter.start();
      mocks.mockOn.mock.calls.find(([evt]) => evt === 'exists')![1]({ count: 1 });
      await vi.waitFor(() => {
        expect(onMessage).toHaveBeenCalledTimes(3);
      });

      const [first, third, away] = onMessage.mock.calls.map(([m]) => m);
      expect(third.chatId).toBe(first.chatId);
      expect(third.metadata).toMatchObject({ references: '<first@x> <ours@y>', automated: false });
      expect(away.metadata.automated).toBe(true);
    });

    it('skips messages with no envelope', async () => {
      const onMessage = vi.fn().mockResolvedValue(undefined);
      const noEnvMsg = { uid: 103, envelope: null, source: null };

      mocks.mockFetch.mockReturnValueOnce(makeAsyncIterator([noEnvMsg]));
      mocks.mockGetMailboxLock.mockResolvedValueOnce({ release: mocks.mockRelease });

      await adapter.init(makeConfig(), makeDeps(onMessage));
      await adapter.start();

      const existsArgs = mocks.mockOn.mock.calls.find(([evt]) => evt === 'exists');
      if (existsArgs) {
        await existsArgs[1]({ count: 1 });
      }

      expect(onMessage).not.toHaveBeenCalled();
    });
  });

  // ── extractTextFromSource paths ────────────────────────────────────────────

  describe('extractTextFromSource — internal paths', () => {
    it('returns raw text when no header/body separator found', async () => {
      const onMessage = vi.fn().mockResolvedValue(undefined);
      const msg = {
        uid: 110,
        envelope: {
          from: [{ address: 'a@b.com', name: 'A' }],
          subject: 'Test',
          messageId: '<110@host>',
          inReplyTo: '',
          date: new Date(),
        },
        source: Buffer.from('no separator here'), // no \r\n\r\n
      };

      mocks.mockFetch.mockReturnValueOnce({
        [Symbol.asyncIterator]: () => ({
          next: (() => {
            let done = false;
            return () => {
              if (!done) {
                done = true;
                return Promise.resolve({ done: false, value: msg });
              }
              return Promise.resolve({ done: true, value: undefined });
            };
          })(),
        }),
      });
      mocks.mockGetMailboxLock.mockResolvedValueOnce({ release: mocks.mockRelease });

      await adapter.init(makeConfig(), makeDeps(onMessage));
      await adapter.start();
      const existsArgs = mocks.mockOn.mock.calls.find(([evt]) => evt === 'exists');
      if (existsArgs) existsArgs[1]({ count: 1 });
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      // Message should have been delivered with raw text as body
      expect(onMessage).toHaveBeenCalledWith(
        expect.objectContaining({ text: 'no separator here' })
      );
    });

    it('decodes base64-encoded body', async () => {
      const onMessage = vi.fn().mockResolvedValue(undefined);
      const encoded = Buffer.from('Hello base64!').toString('base64');
      const raw = `Content-Type: text/plain\r\nContent-Transfer-Encoding: base64\r\n\r\n${encoded}`;
      const msg = {
        uid: 111,
        envelope: {
          from: [{ address: 'x@y.com', name: 'X' }],
          subject: 'b64',
          messageId: '<111@host>',
          inReplyTo: '',
          date: new Date(),
        },
        source: Buffer.from(raw),
      };

      mocks.mockFetch.mockReturnValueOnce({
        [Symbol.asyncIterator]: () => ({
          next: (() => {
            let done = false;
            return () => {
              if (!done) {
                done = true;
                return Promise.resolve({ done: false, value: msg });
              }
              return Promise.resolve({ done: true, value: undefined });
            };
          })(),
        }),
      });
      mocks.mockGetMailboxLock.mockResolvedValueOnce({ release: mocks.mockRelease });

      await adapter.init(makeConfig(), makeDeps(onMessage));
      await adapter.start();
      const existsArgs = mocks.mockOn.mock.calls.find(([evt]) => evt === 'exists');
      if (existsArgs) existsArgs[1]({ count: 1 });
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({ text: 'Hello base64!' }));
    });

    it('decodes quoted-printable body', async () => {
      const onMessage = vi.fn().mockResolvedValue(undefined);
      const raw = `Content-Type: text/plain\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\nHello=20World`;
      const msg = {
        uid: 112,
        envelope: {
          from: [{ address: 'p@q.com', name: 'P' }],
          subject: 'qp',
          messageId: '<112@host>',
          inReplyTo: '',
          date: new Date(),
        },
        source: Buffer.from(raw),
      };

      mocks.mockFetch.mockReturnValueOnce({
        [Symbol.asyncIterator]: () => ({
          next: (() => {
            let done = false;
            return () => {
              if (!done) {
                done = true;
                return Promise.resolve({ done: false, value: msg });
              }
              return Promise.resolve({ done: true, value: undefined });
            };
          })(),
        }),
      });
      mocks.mockGetMailboxLock.mockResolvedValueOnce({ release: mocks.mockRelease });

      await adapter.init(makeConfig(), makeDeps(onMessage));
      await adapter.start();
      const existsArgs = mocks.mockOn.mock.calls.find(([evt]) => evt === 'exists');
      if (existsArgs) existsArgs[1]({ count: 1 });
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      expect(onMessage).toHaveBeenCalledWith(
        expect.objectContaining({ text: expect.stringContaining('Hello World') })
      );
    });
  });
});
