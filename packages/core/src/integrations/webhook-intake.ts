/**
 * Webhook intake — the routes on which other systems deliver events.
 *
 * They need no login: the proof is the signature or the token of the delivery. So a webhook
 * becomes public only here, where it cannot be registered without a check of that proof.
 */

import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyRequest, preHandlerHookHandler } from 'fastify';
import { sendError, toErrorMessage } from '../utils/errors.js';
import type { WebhookDeliveryStorage } from './webhook-delivery-storage.js';

/** What a sender without a login may make the gateway read. */
const MAX_BODY_BYTES = 1024 * 1024;

type Payload = Record<string, unknown>;

/** `genuine`, or why the delivery is refused. */
export type WebhookVerdict = 'genuine' | { status: 400 | 401 | 404 | 503; message: string };

export interface WebhookRoute {
  url: string;
  preHandler?: preHandlerHookHandler[];
  deliveries: Pick<WebhookDeliveryStorage, 'claim' | 'release'>;
  /** Checks the proof against the bytes received, before anything is read from them. */
  verify(request: FastifyRequest, received: Buffer): WebhookVerdict | Promise<WebhookVerdict>;
  /** Whether the same body can come twice and mean two events. Unless told otherwise: no. */
  mayRepeat?: (payload: Payload) => boolean;
  /** Processes a genuine delivery and returns the answer. */
  handle(request: FastifyRequest, payload: Payload, received: Buffer): Promise<object>;
}

export function registerWebhook(app: FastifyInstance, route: WebhookRoute): void {
  // A scope of its own, because the signature covers the bytes received: elsewhere the body
  // is parsed right away, and written out again it need not be the same.
  void app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser(
      'application/json',
      { parseAs: 'buffer', bodyLimit: MAX_BODY_BYTES },
      (_request, received, done) => {
        done(null, received);
      }
    );

    scope.post(
      route.url,
      { config: { access: 'public' }, preHandler: route.preHandler ?? [] },
      async (request, reply) => {
        const received = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);

        const verdict = await route.verify(request, received);
        if (verdict !== 'genuine') return sendError(reply, verdict.status, verdict.message);

        let payload: unknown;
        try {
          payload = JSON.parse(received.toString('utf8'));
        } catch {
          return sendError(reply, 400, 'The body is not valid JSON');
        }
        if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
          return sendError(reply, 400, 'The body must be a JSON object');
        }

        // The body, not the delivery id in the header: the signature does not cover that
        const delivery = route.mayRepeat?.(payload as Payload)
          ? null
          : createHash('sha256')
              .update(JSON.stringify([route.url, request.params]))
              .update(received)
              .digest('hex');
        if (delivery && !(await route.deliveries.claim(delivery))) {
          return { received: true, duplicate: true };
        }

        try {
          return await route.handle(request, payload as Payload, received);
        } catch (err) {
          if (delivery) await route.deliveries.release(delivery);
          return sendError(reply, 400, toErrorMessage(err));
        }
      }
    );
  });
}

/** One value of a request header; a sender may repeat it. */
export function header(request: FastifyRequest, name: string): string {
  const value = request.headers[name];
  return (Array.isArray(value) ? value[0] : value) ?? '';
}
