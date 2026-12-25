/**
 * Whom a request to core is made for. A YEOMAN MCP tool that a personality runs comes back
 * to core with the key of the MCP service, which says nothing of the personality. So core
 * signs its name into the tool call, the service sends it back unread, and the agents that
 * such a request starts, say those of a workflow, get no more tools than the personality has.
 */

import type { FastifyReply, FastifyRequest, HookHandlerDoneFunction } from 'fastify';
import { jwtVerify, SignJWT } from 'jose';
import { ACTING_PERSONALITY_HEADER } from '@secureyeoman/shared';
import { actingPersonality, loadActingPersonality } from '../ai/mcp-tool-selection.js';
import type { SecureYeoman } from '../secureyeoman.js';
import { sendError } from '../utils/errors.js';

/** Not 'access': the token names a personality and lets nobody in. */
const TOKEN_TYPE = 'acting_personality';

export async function signActingPersonality(secret: string, personalityId: string) {
  return new SignJWT({ type: TOKEN_TYPE, sub: personalityId })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(new TextEncoder().encode(secret));
}

/** The id of the personality; throws for anything that `signActingPersonality` did not make. */
export async function verifyActingPersonality(secret: string, token: string): Promise<string> {
  const { payload } = await jwtVerify(token, new TextEncoder().encode(secret), {
    algorithms: ['HS256'],
  });
  if (payload.type !== TOKEN_TYPE || !payload.sub) throw new Error('Not an acting personality');
  return payload.sub;
}

/**
 * Runs the handler of a request that names a personality on its behalf. A name that core did
 * not sign is refused: without it the operator's switches would decide alone. To be added as
 * `preHandler`, as reading the body loses the context that an earlier hook sets.
 */
export function createActingPersonalityHook(secureYeoman: SecureYeoman) {
  return (request: FastifyRequest, reply: FastifyReply, done: HookHandlerDoneFunction): void => {
    const token = request.headers[ACTING_PERSONALITY_HEADER];
    if (token === undefined) {
      done();
      return;
    }
    const verify = async () => {
      const mcpClient = secureYeoman.getMcpClientManager();
      if (!mcpClient) throw new Error('MCP is switched off');
      return mcpClient.verifyActingPersonality(String(token));
    };
    verify().then(
      (id) => {
        loadActingPersonality(secureYeoman.getSoulManager(), id).then((personality) => {
          actingPersonality.run(personality, done);
        }, done);
      },
      () => {
        sendError(reply, 403, `The header ${ACTING_PERSONALITY_HEADER} is not valid`);
      }
    );
  };
}
