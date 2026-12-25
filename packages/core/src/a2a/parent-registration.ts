/**
 * How a headless runtime (agent, edge) makes itself known to a parent instance.
 *
 * `/a2a/peers` takes a peer at any public address, as untrusted. The parent asks the runtime at
 * `/.well-known/a2a-agent` who it is, so one that registers again after a restart stays the same
 * peer. `/a2a/peers/local` is something else in each server: the TypeScript gateway takes there
 * what runs on its own machine, as trusted; sy-core takes edge nodes from anywhere, as untrusted
 * and into its fleet.
 */

import { createHash } from 'node:crypto';
import { isIPv4, isIPv6 } from 'node:net';
import os from 'node:os';
import { authHeaders } from '../cli/utils.js';
import { manualDiscover } from './discovery.js';
import type { PeerAgent } from './types.js';

const TIMEOUT_MS = 10_000;

export interface ParentRegistrationOptions {
  parentUrl: string;
  /** API key or session token of the parent */
  token?: string;
  /** Where the parent reaches this runtime, set by the operator */
  publicUrl?: string;
  /** The setting that holds `publicUrl`, for the error message */
  publicUrlEnv: string;
  /** Bind address */
  host: string;
  port: number;
  /** The id this runtime gives at `/.well-known/a2a-agent` */
  peerId: string;
  /** What an edge node tells sy-core about itself */
  node?: { capabilities: object; version: string };
}

export interface ParentRegistration {
  peerId: string;
  /** The address the parent has for this runtime */
  url: string;
  /** `unknown` on the parent's own machine, where it does not try the address */
  status: PeerAgent['status'];
}

export function isLoopbackHost(host: string): boolean {
  const name = host.replace(/^\[|\]$/g, '').toLowerCase();
  return name === 'localhost' || name === '::1' || (isIPv4(name) && name.startsWith('127.'));
}

/**
 * The id under which the parent keeps a runtime. An address set by the operator outlives the
 * container behind it, whose node id is new each time; the port tells runtimes on one node apart.
 */
export function peerIdOf(publicUrl: string | undefined, nodeId: string, port: number): string {
  return publicUrl
    ? createHash('sha256').update(publicUrl).digest('hex').slice(0, 16)
    : `${nodeId}-${port}`;
}

/**
 * Where the parent reaches this runtime. `anyHost` when that is not known here: sy-core then takes
 * the address that an edge node calls from.
 */
function ownAddress(opts: ParentRegistrationOptions): { url: string; anyHost?: true } {
  if (opts.publicUrl) {
    if (!/^https?:\/\//.test(opts.publicUrl) || !URL.canParse(opts.publicUrl)) {
      throw new Error(`${opts.publicUrlEnv} is not an http URL: ${opts.publicUrl}`);
    }
    return { url: opts.publicUrl.replace(/\/+$/, '') };
  }

  const everywhere = opts.host === '0.0.0.0' || opts.host === '::';
  const host = everywhere ? '127.0.0.1' : opts.host;
  const url = `http://${isIPv6(host) ? `[${host}]` : host}:${opts.port}`;
  if (isLoopbackHost(host) && !isLoopbackHost(new URL(opts.parentUrl).hostname)) {
    if (everywhere && opts.node) return { url: `http://0.0.0.0:${opts.port}`, anyHost: true };
    throw new Error(
      `the parent cannot reach ${host}, which is this machine. ` +
        `Set ${opts.publicUrlEnv} to an address of this node that the parent can reach`
    );
  }
  return { url };
}

export async function registerWithParent(
  opts: ParentRegistrationOptions
): Promise<ParentRegistration> {
  const { url, anyHost } = ownAddress(opts);
  const local = isLoopbackHost(new URL(url).hostname);

  const peers = `${opts.parentUrl.replace(/\/+$/, '')}/api/v1/a2a/peers`;
  const headers = { 'Content-Type': 'application/json', ...authHeaders(opts.token) };
  const post = (path: string, body: object): Promise<Response> =>
    fetch(peers + path, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });

  let response: Response | undefined;
  if (local || opts.node) {
    let self = { id: opts.peerId, name: os.hostname() };
    if (local || anyHost) {
      // The parent takes this as it is told, so make sure that there is something.
      const here = anyHost ? `http://127.0.0.1:${opts.port}` : url;
      const [found] = await manualDiscover([here]);
      if (!found) throw new Error(`nothing that can be registered answers at ${here}`);
      self = found;
    }
    response = await post('/local', { url, id: self.id, name: self.name, ...opts.node });
    if (response.status === 400 || response.status === 405) {
      if (local || anyHost) {
        throw new Error(
          `the parent does not take ${url} (${response.status}): ${await response.text()}. ` +
            `Set ${opts.publicUrlEnv} to a host name of this node`
        );
      }
      response = undefined;
    }
  }
  // Here the parent asks the runtime who it is.
  const visited = !response;
  response ??= await post('', { url });

  const known = response.status === 409;
  if (known) {
    // sy-core keeps the peer it has, where the TypeScript gateway updates it.
    response = await fetch(`${peers}/${opts.peerId}`, {
      headers,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  }
  if (!response.ok) {
    throw new Error(
      `the parent refused to register ${url} (${response.status}): ${await response.text()}`
    );
  }

  const { peer } = (await response.json()) as { peer: PeerAgent };
  if (known && peer.url !== url) {
    throw new Error(
      `the parent has this node at ${peer.url}, not ${url}. Remove the peer ${peer.id} there first`
    );
  }
  if (visited && !known && peer.status !== 'online') {
    // It keeps such a peer under an id of its own, so that every start would add one more.
    await fetch(`${peers}/${peer.id}`, {
      method: 'DELETE',
      headers: authHeaders(opts.token),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    throw new Error(`the parent does not reach this node at ${url}. Check ${opts.publicUrlEnv}`);
  }
  return { peerId: peer.id, url: peer.url, status: peer.status };
}
