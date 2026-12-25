import { z } from 'zod';

/**
 * An IP address as Node reports it for a peer: IPv4, IPv6, or a link-local IPv6
 * address with its zone (`fe80::1%eth0`), which `z.ipv6()` does not take.
 */
export const IpAddressSchema = z.union(
  [z.ipv4(), z.ipv6(), z.string().regex(/^fe80:(:[0-9a-fA-F]{0,4}){0,4}%[0-9a-zA-Z]+$/)],
  { error: 'Invalid IP address' }
);
