import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ─── Hoisted mocks ────────────────────────────────────────────

const { mockPoolInstance, MockPool, mockTypesSetTypeParser } = vi.hoisted(() => {
  const mockPoolInstance = {
    on: vi.fn(),
    end: vi.fn().mockResolvedValue(undefined),
    query: vi.fn(),
    connect: vi.fn(),
  };
  const MockPool = vi.fn().mockImplementation(function () {
    return mockPoolInstance;
  });
  const mockTypesSetTypeParser = vi.fn();
  return { mockPoolInstance, MockPool, mockTypesSetTypeParser };
});

vi.mock('pg', () => ({
  default: {
    Pool: MockPool,
    types: { setTypeParser: mockTypesSetTypeParser, builtins: { INT8: 20 } },
  },
}));

vi.mock('../logging/logger.js', () => ({
  getLogger: vi.fn().mockReturnValue({ error: vi.fn(), warn: vi.fn(), info: vi.fn() }),
}));

// ─── Tests ────────────────────────────────────────────────────

import {
  initPool,
  getPool,
  closePool,
  resetPool,
  initPoolFromConfig,
  initReplicaPools,
  getReadPool,
  hasReadReplicas,
  getReplicaCount,
} from './pg-pool.js';

describe('pg-pool', () => {
  const baseConfig = {
    host: 'localhost',
    port: 5432,
    database: 'testdb',
    user: 'testuser',
    password: 'testpass',
    ssl: false,
    poolSize: 5,
  };

  beforeEach(() => {
    resetPool();
    mockPoolInstance.on.mockClear();
    mockPoolInstance.end.mockClear().mockResolvedValue(undefined);
    MockPool.mockClear();
    // Re-set implementation each time to survive test isolation
    MockPool.mockImplementation(function () {
      return mockPoolInstance;
    });
  });

  afterEach(() => {
    delete process.env.DATABASE_HOST;
    delete process.env.DATABASE_USER;
    delete process.env.DATABASE_NAME;
    delete process.env.DATABASE_PORT;
    delete process.env.DATABASE_URL;
    delete process.env.PGSSLMODE;
  });

  describe('getPool', () => {
    it('throws if pool not initialized', () => {
      expect(() => getPool()).toThrow('PostgreSQL pool not initialized');
    });

    it('returns pool after initPool', () => {
      initPool(baseConfig);
      expect(getPool()).toBe(mockPoolInstance);
    });
  });

  describe('initPool', () => {
    it('creates a Pool with the provided config', () => {
      initPool(baseConfig);
      expect(MockPool).toHaveBeenCalledWith(
        expect.objectContaining({
          host: 'localhost',
          port: 5432,
          database: 'testdb',
          user: 'testuser',
          password: 'testpass',
          max: 5,
        })
      );
    });

    it('returns the pool instance', () => {
      const pool = initPool(baseConfig);
      expect(pool).toBe(mockPoolInstance);
    });

    it('returns existing pool on second call (singleton)', () => {
      initPool(baseConfig);
      initPool(baseConfig);
      expect(MockPool).toHaveBeenCalledTimes(1);
    });

    it('registers an error handler on the pool', () => {
      initPool(baseConfig);
      expect(mockPoolInstance.on).toHaveBeenCalledWith('error', expect.any(Function));
    });

    it('passes ssl: false when ssl option is false', () => {
      initPool(baseConfig);
      expect(MockPool).toHaveBeenCalledWith(expect.objectContaining({ ssl: false }));
    });

    it('passes ssl object with rejectUnauthorized: true when ssl option is true (secure default)', () => {
      initPool({ ...baseConfig, ssl: true });
      expect(MockPool).toHaveBeenCalledWith(
        expect.objectContaining({ ssl: { rejectUnauthorized: true } })
      );
    });

    it('passes ssl object with rejectUnauthorized: false when sslRejectUnauthorized is false', () => {
      initPool({ ...baseConfig, ssl: true, sslRejectUnauthorized: false });
      expect(MockPool).toHaveBeenCalledWith(
        expect.objectContaining({ ssl: { rejectUnauthorized: false } })
      );
    });

    it('includes idle/connection timeouts', () => {
      initPool(baseConfig);
      expect(MockPool).toHaveBeenCalledWith(
        expect.objectContaining({
          idleTimeoutMillis: 30_000,
          connectionTimeoutMillis: 5_000,
        })
      );
    });
  });

  describe('closePool', () => {
    it('calls pool.end() and resets the reference', async () => {
      initPool(baseConfig);
      await closePool();
      expect(mockPoolInstance.end).toHaveBeenCalled();
      expect(() => getPool()).toThrow('not initialized');
    });

    it('is a no-op if pool was never initialized', async () => {
      await closePool(); // should not throw
      expect(mockPoolInstance.end).not.toHaveBeenCalled();
    });

    it('allows re-initialization after close', async () => {
      initPool(baseConfig);
      await closePool();
      initPool(baseConfig);
      expect(MockPool).toHaveBeenCalledTimes(2);
    });
  });

  describe('resetPool', () => {
    it('clears the pool reference without calling end()', () => {
      initPool(baseConfig);
      resetPool();
      expect(() => getPool()).toThrow('not initialized');
      expect(mockPoolInstance.end).not.toHaveBeenCalled();
    });
  });

  describe('read replicas (Phase 137)', () => {
    it('hasReadReplicas returns false when no replicas', () => {
      expect(hasReadReplicas()).toBe(false);
    });

    it('getReadPool falls back to primary when no replicas', () => {
      initPool(baseConfig);
      expect(getReadPool()).toBe(mockPoolInstance);
    });

    it('initReplicaPools creates replica pools', () => {
      initPool(baseConfig);

      // Each call returns a new mock instance
      let callCount = 0;
      const replicaInstances: any[] = [];
      MockPool.mockImplementation(function () {
        callCount++;
        const inst = { ...mockPoolInstance, _replicaIdx: callCount };
        replicaInstances.push(inst);
        return inst;
      });

      initReplicaPools([{ host: 'r1' }, { host: 'r2' }], baseConfig, 3);

      expect(hasReadReplicas()).toBe(true);
      expect(getReplicaCount()).toBe(2);
    });

    it('getReadPool round-robins across replicas', () => {
      // Reset and create distinct pool mocks
      resetPool();
      MockPool.mockClear();

      const pools: any[] = [];
      MockPool.mockImplementation(function () {
        const p = { ...mockPoolInstance, _id: pools.length };
        pools.push(p);
        return p;
      });

      initPool(baseConfig); // pools[0] = primary
      initReplicaPools([{ host: 'r1' }, { host: 'r2' }], baseConfig);
      // pools[1] = replica0, pools[2] = replica1

      const p1 = getReadPool();
      const p2 = getReadPool();
      const p3 = getReadPool();

      // Should alternate between replica pools
      expect(p1).not.toBe(p2);
      expect(p1).toBe(p3); // round-robin wraps
    });

    it('closePool closes replica pools', async () => {
      const endFns: any[] = [];
      MockPool.mockImplementation(function () {
        const endFn = vi.fn().mockResolvedValue(undefined);
        endFns.push(endFn);
        return { ...mockPoolInstance, end: endFn, on: vi.fn() };
      });

      initPool(baseConfig);
      initReplicaPools([{ host: 'r1' }], baseConfig);

      await closePool();

      // Primary + 1 replica = 2 end() calls
      expect(endFns).toHaveLength(2);
      endFns.forEach((fn) => expect(fn).toHaveBeenCalled());
      expect(hasReadReplicas()).toBe(false);
    });

    it('resetPool clears replica state', () => {
      MockPool.mockImplementation(function () {
        return { ...mockPoolInstance, on: vi.fn(), end: vi.fn() };
      });

      initPool(baseConfig);
      initReplicaPools([{ host: 'r1' }], baseConfig);

      resetPool();
      expect(hasReadReplicas()).toBe(false);
      expect(getReplicaCount()).toBe(0);
    });
  });

  describe('initPoolFromConfig', () => {
    it('uses DatabaseConfig values when env vars are absent', () => {
      initPoolFromConfig({
        host: 'cfghost',
        port: 5433,
        database: 'cfgdb',
        user: 'cfguser',
        passwordEnv: 'NONEXISTENT_PW_VAR',
        ssl: false,
        poolSize: 3,
      } as any);

      expect(MockPool).toHaveBeenCalledWith(
        expect.objectContaining({
          host: 'cfghost',
          user: 'cfguser',
          database: 'cfgdb',
          password: 'secureyeoman_dev', // default fallback
        })
      );
    });

    it('overrides host/user/database from env vars', () => {
      process.env.DATABASE_HOST = 'envhost';
      process.env.DATABASE_USER = 'envuser';
      process.env.DATABASE_NAME = 'envdb';

      initPoolFromConfig({
        host: 'cfghost',
        port: 5432,
        database: 'cfgdb',
        user: 'cfguser',
        passwordEnv: 'NONEXISTENT_PW_VAR',
        ssl: false,
        poolSize: 5,
      } as any);

      expect(MockPool).toHaveBeenCalledWith(
        expect.objectContaining({
          host: 'envhost',
          user: 'envuser',
          database: 'envdb',
        })
      );
    });

    it('takes the port from DATABASE_PORT and refuses one that is none', () => {
      const config = { ...baseConfig, passwordEnv: 'NONEXISTENT_PW_VAR' } as any;

      initPoolFromConfig(config);
      expect(MockPool).toHaveBeenLastCalledWith(expect.objectContaining({ port: 5432 }));

      resetPool();
      process.env.DATABASE_PORT = '25060';
      initPoolFromConfig(config);
      expect(MockPool).toHaveBeenLastCalledWith(expect.objectContaining({ port: 25060 }));

      resetPool();
      process.env.DATABASE_PORT = 'http';
      expect(() => initPoolFromConfig(config)).toThrow('DATABASE_PORT');
    });

    describe('DATABASE_URL and TLS', () => {
      const config = { ...baseConfig, passwordEnv: 'NONEXISTENT_PW_VAR' } as any;
      const connect = (env: Record<string, string>) => {
        resetPool();
        Object.assign(process.env, env);
        initPoolFromConfig(config);
        return MockPool.mock.lastCall![0];
      };

      it('wins over the separate variables and is decoded', () => {
        const options = connect({
          DATABASE_HOST: 'envhost',
          DATABASE_PORT: '6432',
          DATABASE_URL:
            'postgresql://sy%40tenant:a%2Fb%23c@db.internal:25060/sy_main?sslmode=require',
        });
        expect(options).toMatchObject({
          host: 'db.internal',
          port: 25060,
          user: 'sy@tenant',
          password: 'a/b#c',
          database: 'sy_main',
          ssl: { rejectUnauthorized: true },
        });
      });

      it('takes what it leaves out from the configuration file', () => {
        expect(connect({ DATABASE_URL: 'postgres://[::1]' })).toMatchObject({
          host: '::1',
          port: 5432,
          user: 'testuser',
          database: 'testdb',
          ssl: false,
        });
      });

      it('counts as unset when it is empty', () => {
        expect(connect({ DATABASE_URL: '', DATABASE_HOST: 'envhost' }).host).toBe('envhost');
      });

      it.each(['sy:hunter2@db/sy', 'mysql://sy:hunter2@db/sy', 'postgres://sy:hunter2%@db/sy'])(
        'refuses %s without quoting the password',
        (url) => {
          let message = '';
          try {
            connect({ DATABASE_URL: url });
          } catch (err) {
            message = (err as Error).message;
          }
          expect(message).toContain('DATABASE_URL');
          expect(message).not.toContain('hunter2');
        }
      );

      it('switches TLS on and off with PGSSLMODE, and the URL decides first', () => {
        expect(connect({ PGSSLMODE: 'require' }).ssl).toEqual({ rejectUnauthorized: true });
        expect(connect({ PGSSLMODE: 'prefer' }).ssl).toBe(false);
        expect(
          connect({ PGSSLMODE: 'require', DATABASE_URL: 'postgres://db/sy?sslmode=disable' }).ssl
        ).toBe(false);
        delete process.env.DATABASE_URL;
        expect(() => connect({ PGSSLMODE: 'yes' })).toThrow('PGSSLMODE');
      });
    });

    it('reads password from the configured env var', () => {
      process.env.MY_TEST_PW = 'secretpassword';

      initPoolFromConfig({
        host: 'localhost',
        port: 5432,
        database: 'db',
        user: 'user',
        passwordEnv: 'MY_TEST_PW',
        ssl: false,
        poolSize: 5,
      } as any);

      expect(MockPool).toHaveBeenCalledWith(
        expect.objectContaining({ password: 'secretpassword' })
      );

      delete process.env.MY_TEST_PW;
    });
  });
});
