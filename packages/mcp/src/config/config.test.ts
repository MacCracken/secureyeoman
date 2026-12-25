import { afterEach, describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { fakeCore } from '../test-support/fake-core.js';
import { enrichConfigWithSecrets, loadConfig } from './config.js';

describe('config', () => {
  it('should load defaults when no env vars set', () => {
    const config = loadConfig({});
    expect(config.enabled).toBe(true);
    expect(config.port).toBe(3001);
    expect(config.host).toBe('127.0.0.1');
    expect(config.transport).toBe('streamable-http');
    expect(config.autoRegister).toBe(true);
    expect(config.coreUrl).toBe('http://127.0.0.1:18789');
    expect(config.exposeFilesystem).toBe(false);
    expect(config.allowedPaths).toEqual([]);
    expect(config.rateLimitPerTool).toBe(30);
    expect(config.logLevel).toBe('info');
  });

  it('should parse env vars', () => {
    const config = loadConfig({
      MCP_ENABLED: 'false',
      MCP_PORT: '4000',
      MCP_HOST: '0.0.0.0',
      MCP_TRANSPORT: 'streamable-http',
      MCP_AUTO_REGISTER: 'false',
      MCP_CORE_URL: 'http://localhost:9999',
      SECUREYEOMAN_TOKEN_SECRET: 'a-test-token-secret-that-is-at-least-32-chars',
      MCP_EXPOSE_FILESYSTEM: 'true',
      MCP_ALLOWED_PATHS: '/tmp,/var/data',
      MCP_RATE_LIMIT_PER_TOOL: '50',
      MCP_LOG_LEVEL: 'debug',
    });

    expect(config.enabled).toBe(false);
    expect(config.port).toBe(4000);
    expect(config.host).toBe('0.0.0.0');
    expect(config.transport).toBe('streamable-http');
    expect(config.autoRegister).toBe(false);
    expect(config.coreUrl).toBe('http://localhost:9999');
    expect(config.tokenSecret).toBe('a-test-token-secret-that-is-at-least-32-chars');
    expect(config.exposeFilesystem).toBe(true);
    expect(config.allowedPaths).toEqual(['/tmp', '/var/data']);
    expect(config.rateLimitPerTool).toBe(50);
    expect(config.logLevel).toBe('debug');
  });

  it('should handle MCP_ENABLED=1 as true', () => {
    const config = loadConfig({ MCP_ENABLED: '1' });
    expect(config.enabled).toBe(true);
  });

  it('should handle invalid port gracefully', () => {
    const config = loadConfig({ MCP_PORT: 'abc' });
    expect(config.port).toBe(3001);
  });

  it('should throw on invalid transport', () => {
    expect(() => loadConfig({ MCP_TRANSPORT: 'invalid' })).toThrow();
  });

  it('should throw on invalid log level', () => {
    expect(() => loadConfig({ MCP_LOG_LEVEL: 'invalid' })).toThrow();
  });

  it('should throw on port out of range', () => {
    expect(() => loadConfig({ MCP_PORT: '80' })).toThrow();
  });

  it('should parse empty allowed paths', () => {
    const config = loadConfig({ MCP_ALLOWED_PATHS: '' });
    expect(config.allowedPaths).toEqual([]);
  });

  // ─── Web config defaults ─────────────────────────────────

  it('should default MCP_EXPOSE_WEB to false', () => {
    const config = loadConfig({});
    expect(config.exposeWeb).toBe(false);
  });

  it('should parse MCP_EXPOSE_WEB=true', () => {
    const config = loadConfig({ MCP_EXPOSE_WEB: 'true' });
    expect(config.exposeWeb).toBe(true);
  });

  it('should split MCP_ALLOWED_URLS on commas', () => {
    const config = loadConfig({
      MCP_ALLOWED_URLS: 'example.com, api.github.com ,docs.rs',
    });
    expect(config.allowedUrls).toEqual(['example.com', 'api.github.com', 'docs.rs']);
  });

  it('should default MCP_WEB_RATE_LIMIT to 10', () => {
    const config = loadConfig({});
    expect(config.webRateLimitPerMinute).toBe(10);
  });

  it('should default MCP_WEB_SEARCH_PROVIDER to duckduckgo', () => {
    const config = loadConfig({});
    expect(config.webSearchProvider).toBe('duckduckgo');
  });

  it('should accept serpapi as MCP_WEB_SEARCH_PROVIDER', () => {
    const config = loadConfig({ MCP_WEB_SEARCH_PROVIDER: 'serpapi' });
    expect(config.webSearchProvider).toBe('serpapi');
  });

  it('should accept tavily as MCP_WEB_SEARCH_PROVIDER', () => {
    const config = loadConfig({ MCP_WEB_SEARCH_PROVIDER: 'tavily' });
    expect(config.webSearchProvider).toBe('tavily');
  });

  it('should throw on invalid MCP_WEB_SEARCH_PROVIDER', () => {
    expect(() => loadConfig({ MCP_WEB_SEARCH_PROVIDER: 'google' })).toThrow();
  });

  // ─── Browser config defaults ──────────────────────────────

  it('should default MCP_EXPOSE_BROWSER to false', () => {
    const config = loadConfig({});
    expect(config.exposeBrowser).toBe(false);
  });

  it('should default MCP_BROWSER_ENGINE to playwright', () => {
    const config = loadConfig({});
    expect(config.browserEngine).toBe('playwright');
  });

  it('should default MCP_BROWSER_MAX_PAGES to 3', () => {
    const config = loadConfig({});
    expect(config.browserMaxPages).toBe(3);
  });

  it('should default MCP_BROWSER_TIMEOUT_MS to 30000', () => {
    const config = loadConfig({});
    expect(config.browserTimeoutMs).toBe(30000);
  });

  it('should parse browser config from env vars', () => {
    const config = loadConfig({
      MCP_EXPOSE_BROWSER: 'true',
      MCP_BROWSER_ENGINE: 'puppeteer',
      MCP_BROWSER_MAX_PAGES: '5',
      MCP_BROWSER_TIMEOUT_MS: '60000',
    });
    expect(config.exposeBrowser).toBe(true);
    expect(config.browserEngine).toBe('puppeteer');
    expect(config.browserMaxPages).toBe(5);
    expect(config.browserTimeoutMs).toBe(60000);
  });

  it('should throw on invalid MCP_BROWSER_ENGINE', () => {
    expect(() => loadConfig({ MCP_BROWSER_ENGINE: 'selenium' })).toThrow();
  });

  // ─── Tool group switches ─────────────────────────────────

  it('reads the network tool settings', () => {
    const config = loadConfig({
      MCP_EXPOSE_NETWORK_TOOLS: 'true',
      MCP_ALLOWED_NETWORK_TARGETS: '10.0.0.0/24, sw1.example.com',
      NETBOX_URL: 'https://netbox.example.com',
      NETBOX_TOKEN: 'netbox-token',
      NVD_API_KEY: 'nvd-key',
    });
    expect(config).toMatchObject({
      exposeNetworkTools: true,
      allowedNetworkTargets: ['10.0.0.0/24', 'sw1.example.com'],
      netboxUrl: 'https://netbox.example.com',
      netboxToken: 'netbox-token',
      nvdApiKey: 'nvd-key',
    });
  });

  it('keeps every group off that is not switched on', () => {
    const on = Object.entries(loadConfig({}))
      .filter(([key, value]) => key.startsWith('expose') && value === true)
      .map(([key]) => key);
    expect(on.sort()).toEqual([
      'exposeCharting',
      'exposeExcalidraw',
      'exposePdf',
      'exposePdfAdvanced',
      'exposeVoiceTools',
      'exposeWebScraping', // these two only within MCP_EXPOSE_WEB
      'exposeWebSearch',
    ]);
  });

  it('can switch off the groups that are on by default', () => {
    expect(
      loadConfig({
        MCP_EXPOSE_PDF: 'false',
        MCP_EXPOSE_PDF_ADVANCED: 'false',
        MCP_EXPOSE_CHARTING: 'false',
        MCP_EXPOSE_EXCALIDRAW: 'false',
      })
    ).toMatchObject({
      exposePdf: false,
      exposePdfAdvanced: false,
      exposeCharting: false,
      exposeExcalidraw: false,
    });
  });

  it('reads the CI/CD settings', () => {
    expect(
      loadConfig({
        MCP_EXPOSE_GITHUB_ACTIONS: '1',
        MCP_EXPOSE_JENKINS: 'true',
        JENKINS_URL: 'https://ci.example.com',
        JENKINS_USERNAME: 'bot',
        JENKINS_API_TOKEN: 'j-token',
        MCP_EXPOSE_GITLAB_CI: 'true',
        GITLAB_TOKEN: 'gl-token',
        MCP_EXPOSE_NORTHFLANK: 'true',
        NORTHFLANK_API_KEY: 'nf-key',
      })
    ).toMatchObject({
      exposeGithubActions: true,
      exposeJenkins: true,
      jenkinsUrl: 'https://ci.example.com',
      jenkinsUsername: 'bot',
      jenkinsApiToken: 'j-token',
      exposeGitlabCi: true,
      gitlabUrl: 'https://gitlab.com',
      gitlabToken: 'gl-token',
      exposeNorthflank: true,
      northflankApiKey: 'nf-key',
    });
  });

  it('says that the switch of a withheld group has no effect', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      loadConfig({ MCP_EXPOSE_TWINGATE_TOOLS: 'false', MCP_EXPOSE_EXCALIDRAW: 'false' });
      expect(stderr).not.toHaveBeenCalled();

      const config = loadConfig({
        MCP_EXPOSE_TWINGATE_TOOLS: 'true',
        MCP_EXPOSE_DLP: '1',
      });
      expect(config.exposeTwingateTools).toBe(false);
      expect(config.exposeDlp).toBe(false);
      const written = stderr.mock.calls.map(([line]) => String(line));
      expect(written).toHaveLength(2);
      expect(written[0]).toMatch(/MCP_EXPOSE_TWINGATE_TOOLS=true has no effect: .+/);
      expect(written[1]).toContain('MCP_EXPOSE_DLP=1');
    } finally {
      stderr.mockRestore();
    }
  });

  describe('docs/configuration.md', () => {
    const docs = readFileSync(
      new URL('../../../../docs/configuration.md', import.meta.url),
      'utf8'
    );
    const read = new Set<string>();
    loadConfig(
      new Proxy({} as Record<string, string | undefined>, {
        get: (_target, name) => {
          read.add(String(name));
          return undefined;
        },
      })
    );

    it('names no MCP_* variable that is not read', () => {
      const documented = [...docs.matchAll(/^\| `(MCP_\w+)` \|/gm)].map((match) => match[1]!);
      expect(documented.length).toBeGreaterThan(40);
      const readByCli = 'MCP_CORE_API_KEY';
      expect(documented.filter((name) => !read.has(name) && name !== readByCli)).toEqual([]);
    });

    it('names every variable that is read', () => {
      expect(read.size).toBeGreaterThan(80);
      expect([...read].filter((name) => !docs.includes(`\`${name}\``))).toEqual([]);
    });

    it('gives the real defaults', () => {
      const defaults = [...docs.matchAll(/^\| `(\w+)` \| `([^`]+)` \|/gm)].filter(([, name]) =>
        read.has(name!)
      );
      expect(defaults.length).toBeGreaterThan(50);
      const wrong = defaults.filter(
        ([, name, value]) => !isDeepStrictEqual(loadConfig({ [name!]: value }), loadConfig({}))
      );
      expect(wrong.map(([row]) => row)).toEqual([]);
    });
  });
});

describe('secrets stored in core', () => {
  const config = () => loadConfig({ MCP_TOKEN_SECRET: 'x'.repeat(32), MCP_EXPOSE_WEB: 'true' });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('fill what the environment leaves open', async () => {
    const { client, requests } = fakeCore({
      'POST /api/v1/internal/secrets/resolve': (request: { body: { names: string[] } }) => ({
        secrets: { [request.body.names[0]!]: 'from-core' },
      }),
    });
    const enriched = await enrichConfigWithSecrets(config(), client);
    expect(Object.values(enriched)).toContain('from-core');
    expect(requests).toHaveLength(1);
  });

  it('are reported as missing by a core that does not offer them', async () => {
    const written = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const { client } = fakeCore();
    expect(await enrichConfigWithSecrets(config(), client)).toEqual(config());
    expect(written.mock.calls.join('')).toContain('does not offer this function');
  });
});
