import { describe, it, expect } from 'vitest';
import { IpAddressSchema } from './ip-address.js';

describe('IpAddressSchema', () => {
  it.each(['127.0.0.1', '::1', '2001:db8::1', '::ffff:127.0.0.1', 'fe80::1', 'fe80::1%eth0'])(
    'accepts %s',
    (ip) => {
      expect(IpAddressSchema.parse(ip)).toBe(ip);
    }
  );

  it.each(['', 'localhost', '256.1.1.1', '1.2.3.4/24', '::1%eth0', 'fe80::1%', 'fe80::1%a b'])(
    'rejects %j',
    (ip) => {
      expect(IpAddressSchema.safeParse(ip).success).toBe(false);
    }
  );
});
