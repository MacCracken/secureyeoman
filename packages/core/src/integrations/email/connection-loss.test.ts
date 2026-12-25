/** EmailIntegration with the real ImapFlow client against a minimal IMAP server. */

import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IntegrationConfig } from '@secureyeoman/shared';
import { EmailIntegration } from './adapter.js';
import type { IntegrationDeps } from '../types.js';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const uncaught: unknown[] = [];
const onUncaught = (err: unknown) => uncaught.push(err);

let server: Server;
let sockets: Socket[];
let adapter: EmailIntegration;

beforeEach(async () => {
  uncaught.length = 0;
  process.on('uncaughtException', onUncaught);
  sockets = [];
  server = createServer((socket) => {
    sockets.push(socket);
    socket.on('error', () => undefined);
    socket.write('* OK [CAPABILITY IMAP4rev1 IDLE] ready\r\n');
    socket.on('data', (data) => {
      for (const line of data.toString().split('\r\n').filter(Boolean)) {
        const [tag, command] = line.split(' ');
        if (command === 'SELECT') {
          socket.write('* 1 EXISTS\r\n* OK [UIDVALIDITY 1] ok\r\n* OK [UIDNEXT 2] ok\r\n');
        }
        socket.write(command === 'IDLE' ? '+ idling\r\n' : `${tag} OK done\r\n`);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  await init();
});

async function init(over: Record<string, unknown> = {}): Promise<void> {
  adapter = new EmailIntegration();
  await adapter.init(
    {
      id: 'email-1',
      platform: 'email',
      displayName: 'Mail',
      config: {
        imapHost: '127.0.0.1',
        imapPort: (server.address() as AddressInfo).port,
        smtpHost: '127.0.0.1',
        smtpPort: 1,
        username: 'user@example.com',
        password: 'secret',
        tls: false,
        enableRead: true,
        enableSend: false,
        ...over,
      },
    } as unknown as IntegrationConfig,
    { logger, onMessage: vi.fn() } as unknown as IntegrationDeps
  );
}

afterEach(async () => {
  await adapter.stop();
  for (const socket of sockets) socket.destroy();
  await new Promise((resolve) => server.close(resolve));
  process.off('uncaughtException', onUncaught);
});

describe('EmailIntegration', () => {
  it('turns unhealthy, and does not end the process, when the server resets the connection', async () => {
    await adapter.start();
    expect(adapter.isHealthy()).toBe(true);

    sockets[0]!.resetAndDestroy();

    await vi.waitFor(() => expect(adapter.isHealthy()).toBe(false));
    expect(uncaught).toEqual([]);
  });

  it('is healthy without a connection when it only sends', async () => {
    await init({ enableRead: false, enableSend: true });
    expect(adapter.isHealthy()).toBe(false);

    await adapter.start();
    expect(sockets).toHaveLength(0);
    expect(adapter.isHealthy()).toBe(true);

    await adapter.stop();
    expect(adapter.isHealthy()).toBe(false);
  });
});
