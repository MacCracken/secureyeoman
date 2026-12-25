import type { Server } from 'node:http';

/** Lets the requests under way end, but not longer than whoever stops us waits (docker: 10 s). */
export async function closeServer(server: Server): Promise<void> {
  const limit = setTimeout(() => {
    server.closeAllConnections();
  }, 5_000);
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
  clearTimeout(limit);
}
