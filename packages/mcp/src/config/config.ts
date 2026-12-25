/**
 * MCP Service Configuration — loads config from environment variables,
 * then optionally enriches with secrets from core's SecretsManager.
 */

import { McpServiceConfigSchema, type McpServiceConfig } from '@secureyeoman/shared';

/**
 * Well-known secret names that can be stored in the dashboard Secrets panel
 * instead of .env.  Each maps a SecretsManager key → the McpServiceConfig field
 * it populates (env var takes precedence if set).
 */
export const MCP_SECRET_MAPPINGS: {
  secretName: string;
  configKey: string;
  envVar: string;
  label: string;
  category: string;
}[] = [
  // Search providers
  {
    secretName: 'MCP_WEB_SEARCH_API_KEY',
    configKey: 'webSearchApiKey',
    envVar: 'MCP_WEB_SEARCH_API_KEY',
    label: 'Web Search API Key (SerpAPI / Tavily)',
    category: 'Search',
  },
  {
    secretName: 'BRAVE_SEARCH_API_KEY',
    configKey: 'braveSearchApiKey',
    envVar: 'MCP_BRAVE_SEARCH_API_KEY',
    label: 'Brave Search API Key',
    category: 'Search',
  },
  {
    secretName: 'BING_SEARCH_API_KEY',
    configKey: 'bingSearchApiKey',
    envVar: 'MCP_BING_SEARCH_API_KEY',
    label: 'Bing Search API Key',
    category: 'Search',
  },
  {
    secretName: 'EXA_API_KEY',
    configKey: 'exaApiKey',
    envVar: 'MCP_EXA_API_KEY',
    label: 'Exa Neural Search API Key',
    category: 'Search',
  },
  {
    secretName: 'SEARXNG_URL',
    configKey: 'searxngUrl',
    envVar: 'MCP_SEARXNG_URL',
    label: 'SearXNG Instance URL',
    category: 'Search',
  },
  // Security
  {
    secretName: 'SHODAN_API_KEY',
    configKey: 'shodanApiKey',
    envVar: 'SHODAN_API_KEY',
    label: 'Shodan API Key',
    category: 'Security',
  },
  // Proxy providers
  {
    secretName: 'PROXY_BRIGHTDATA_URL',
    configKey: 'proxyBrightdataUrl',
    envVar: 'MCP_PROXY_BRIGHTDATA_URL',
    label: 'Bright Data Proxy URL',
    category: 'Proxy',
  },
  {
    secretName: 'PROXY_SCRAPINGBEE_KEY',
    configKey: 'proxyScrapingbeeKey',
    envVar: 'MCP_PROXY_SCRAPINGBEE_KEY',
    label: 'ScrapingBee API Key',
    category: 'Proxy',
  },
  {
    secretName: 'PROXY_SCRAPERAPI_KEY',
    configKey: 'proxyScraperapiKey',
    envVar: 'MCP_PROXY_SCRAPERAPI_KEY',
    label: 'ScraperAPI Key',
    category: 'Proxy',
  },
  // External services
  {
    secretName: 'AGNOSTIC_API_KEY',
    configKey: 'agnosticApiKey',
    envVar: 'AGNOSTIC_API_KEY',
    label: 'Agnostic API Key',
    category: 'Services',
  },
  {
    secretName: 'AGNOS_RUNTIME_API_KEY',
    configKey: 'agnosRuntimeApiKey',
    envVar: 'AGNOS_RUNTIME_API_KEY',
    label: 'AGNOS Runtime API Key',
    category: 'Services',
  },
  {
    secretName: 'AGNOS_GATEWAY_API_KEY',
    configKey: 'agnosGatewayApiKey',
    envVar: 'AGNOS_GATEWAY_API_KEY',
    label: 'AGNOS Gateway API Key',
    category: 'Services',
  },
  // QuickBooks
  {
    secretName: 'QUICKBOOKS_CLIENT_ID',
    configKey: 'quickBooksClientId',
    envVar: 'QUICKBOOKS_CLIENT_ID',
    label: 'QuickBooks Client ID',
    category: 'QuickBooks',
  },
  {
    secretName: 'QUICKBOOKS_CLIENT_SECRET',
    configKey: 'quickBooksClientSecret',
    envVar: 'QUICKBOOKS_CLIENT_SECRET',
    label: 'QuickBooks Client Secret',
    category: 'QuickBooks',
  },
  {
    secretName: 'QUICKBOOKS_REALM_ID',
    configKey: 'quickBooksRealmId',
    envVar: 'QUICKBOOKS_REALM_ID',
    label: 'QuickBooks Realm ID',
    category: 'QuickBooks',
  },
  {
    secretName: 'QUICKBOOKS_REFRESH_TOKEN',
    configKey: 'quickBooksRefreshToken',
    envVar: 'QUICKBOOKS_REFRESH_TOKEN',
    label: 'QuickBooks Refresh Token',
    category: 'QuickBooks',
  },
  // Delta
  {
    secretName: 'DELTA_URL',
    configKey: 'deltaUrl',
    envVar: 'DELTA_URL',
    label: 'Delta Instance URL',
    category: 'Services',
  },
  {
    secretName: 'DELTA_API_TOKEN',
    configKey: 'deltaApiToken',
    envVar: 'DELTA_API_TOKEN',
    label: 'Delta API Token',
    category: 'Services',
  },
  // Shruti DAW
  {
    secretName: 'SHRUTI_URL',
    configKey: 'shrutiUrl',
    envVar: 'SHRUTI_URL',
    label: 'Shruti Instance URL',
    category: 'Services',
  },
  {
    secretName: 'SHRUTI_API_KEY',
    configKey: 'shrutiApiKey',
    envVar: 'SHRUTI_API_KEY',
    label: 'Shruti API Key',
    category: 'Services',
  },
];

/**
 * Tool groups whose switch is deliberately not read, and why. A switch must not
 * make a group reachable whose checks do not hold, or that cannot work.
 */
const WITHHELD_GROUPS = {
  exposeTwingateTools:
    'twingate_mcp_connect accepts any host, loopback and metadata services included',
  exposeTerminal: 'sy-core only queues terminal commands and never runs them',
  exposeDlp: 'sy-core does not let the MCP service use the security API',
  exposeSra: 'sy-core does not let the MCP service use the security API',
  exposeTee: 'sy-core does not let the MCP service use the security API',
  exposeConstitutional: 'sy-core does not let the MCP service use the security API',
  exposeOrgIntentTools: 'sy-core does not let the MCP service use the intent API',
  exposeDesktopControl: 'sy-core does not let the MCP service use the desktop API',
} satisfies Partial<Record<keyof McpServiceConfig, string>>;

/** Settings that loadConfig may leave out; the compiler asks for every other one. */
type UnreadSetting =
  | keyof typeof WITHHELD_GROUPS
  // used by withheld groups only
  | 'terminalAllowedCommands';

/** Say on stderr that a switch has no effect, instead of leaving the operator to find out. */
function warnAboutWithheldGroups(
  env: Record<string, string | undefined>,
  config: McpServiceConfig
): void {
  for (const [key, reason] of Object.entries(WITHHELD_GROUPS)) {
    const actual = config[key as keyof typeof WITHHELD_GROUPS];
    const envVar = `MCP_${key.replace(/[A-Z]/g, (letter) => `_${letter}`).toUpperCase()}`;
    if (parseBool(env[envVar], actual) !== actual) {
      process.stderr.write(
        `[secureyeoman-mcp] ${envVar}=${env[envVar]} has no effect: ${reason}.\n`
      );
    }
  }
}

export function loadConfig(
  env: Record<string, string | undefined> = process.env
): McpServiceConfig {
  const raw = {
    enabled: parseBool(env.MCP_ENABLED, true),
    port: parseIntSafe(env.MCP_PORT, 3001),
    host: env.MCP_HOST ?? '127.0.0.1',
    transport: env.MCP_TRANSPORT ?? 'streamable-http',
    autoRegister: parseBool(env.MCP_AUTO_REGISTER, true),
    coreUrl: env.MCP_CORE_URL ?? 'http://127.0.0.1:18789',
    advertiseUrl: env.MCP_ADVERTISE_URL,
    tokenSecret: env.SECUREYEOMAN_TOKEN_SECRET,
    exposeFilesystem: parseBool(env.MCP_EXPOSE_FILESYSTEM, false),
    allowedPaths: parseList(env.MCP_ALLOWED_PATHS),
    exposeWeb: parseBool(env.MCP_EXPOSE_WEB, false),
    allowedUrls: parseList(env.MCP_ALLOWED_URLS),
    webRateLimitPerMinute: parseIntSafe(env.MCP_WEB_RATE_LIMIT, 10),
    exposeWebScraping: parseBool(env.MCP_EXPOSE_WEB_SCRAPING, true),
    exposeWebSearch: parseBool(env.MCP_EXPOSE_WEB_SEARCH, true),
    webSearchProvider: env.MCP_WEB_SEARCH_PROVIDER ?? 'duckduckgo',
    webSearchApiKey: env.MCP_WEB_SEARCH_API_KEY,
    braveSearchApiKey: env.MCP_BRAVE_SEARCH_API_KEY,
    bingSearchApiKey: env.MCP_BING_SEARCH_API_KEY,
    exaApiKey: env.MCP_EXA_API_KEY,
    searxngUrl: env.MCP_SEARXNG_URL,
    exposeBrowser: parseBool(env.MCP_EXPOSE_BROWSER, false),
    browserEngine: env.MCP_BROWSER_ENGINE ?? 'playwright',
    browserHeadless: parseBool(env.MCP_BROWSER_HEADLESS, true),
    browserMaxPages: parseIntSafe(env.MCP_BROWSER_MAX_PAGES, 3),
    browserTimeoutMs: parseIntSafe(env.MCP_BROWSER_TIMEOUT_MS, 30000),
    rateLimitPerTool: parseIntSafe(env.MCP_RATE_LIMIT_PER_TOOL, 30),
    logLevel: env.MCP_LOG_LEVEL ?? 'info',
    proxyEnabled: parseBool(env.MCP_PROXY_ENABLED, false),
    proxyProviders: parseList(env.MCP_PROXY_PROVIDERS),
    proxyStrategy: env.MCP_PROXY_STRATEGY ?? 'round-robin',
    proxyDefaultCountry: env.MCP_PROXY_DEFAULT_COUNTRY,
    proxyBrightdataUrl: env.MCP_PROXY_BRIGHTDATA_URL,
    proxyScrapingbeeKey: env.MCP_PROXY_SCRAPINGBEE_KEY,
    proxyScraperapiKey: env.MCP_PROXY_SCRAPERAPI_KEY,
    proxyMaxRetries: parseIntSafe(env.MCP_PROXY_MAX_RETRIES, 3),
    proxyRetryBaseDelayMs: parseIntSafe(env.MCP_PROXY_RETRY_BASE_DELAY_MS, 1000),
    exposeSecurityTools: parseBool(env.MCP_EXPOSE_SECURITY_TOOLS, false),
    securityToolsMode: (env.MCP_SECURITY_TOOLS_MODE ?? 'native') as 'native' | 'docker-exec',
    securityToolsContainer: env.MCP_SECURITY_TOOLS_CONTAINER ?? 'kali-sy-toolkit',
    allowedTargets: parseList(env.MCP_ALLOWED_TARGETS),
    shodanApiKey: env.SHODAN_API_KEY,
    exposeAgnosticTools: parseBool(env.MCP_EXPOSE_AGNOSTIC_TOOLS, false),
    agnosticUrl: env.AGNOSTIC_URL ?? 'http://127.0.0.1:8000',
    agnosticEmail: env.AGNOSTIC_EMAIL,
    agnosticPassword: env.AGNOSTIC_PASSWORD,
    agnosticApiKey: env.AGNOSTIC_API_KEY,
    exposeAgnosTools: parseBool(env.MCP_EXPOSE_AGNOS_TOOLS, false),
    agnosRuntimeUrl: env.AGNOS_RUNTIME_URL ?? 'http://127.0.0.1:8090',
    agnosGatewayUrl: env.AGNOS_GATEWAY_URL ?? 'http://127.0.0.1:8088',
    agnosRuntimeApiKey: env.AGNOS_RUNTIME_API_KEY,
    agnosGatewayApiKey: env.AGNOS_GATEWAY_API_KEY,
    agnosBridgeProfile: env.AGNOS_BRIDGE_PROFILE ?? 'full',
    exposeQuickBooksTools: parseBool(env.MCP_EXPOSE_QUICKBOOKS_TOOLS, false),
    quickBooksEnvironment: (env.QUICKBOOKS_ENVIRONMENT ?? 'sandbox') as 'sandbox' | 'production',
    quickBooksClientId: env.QUICKBOOKS_CLIENT_ID,
    quickBooksClientSecret: env.QUICKBOOKS_CLIENT_SECRET,
    quickBooksRealmId: env.QUICKBOOKS_REALM_ID,
    quickBooksRefreshToken: env.QUICKBOOKS_REFRESH_TOKEN,
    respectContentSignal: parseBool(env.MCP_RESPECT_CONTENT_SIGNAL, true),
    allowBruteForce: parseBool(env.MCP_ALLOW_BRUTE_FORCE, false),
    exposeDockerTools: parseBool(env.MCP_EXPOSE_DOCKER, false),
    dockerMode: (env.MCP_DOCKER_MODE ?? 'socket') as 'socket' | 'dind',
    dockerHost: env.MCP_DOCKER_HOST,
    exposeBullshiftTools: parseBool(env.MCP_EXPOSE_BULLSHIFT_TOOLS, false),
    exposePhotisnadiTools: parseBool(env.MCP_EXPOSE_PHOTISNADI_TOOLS, false),
    exposeIfranTools: parseBool(env.MCP_EXPOSE_IFRAN_TOOLS, false),
    exposeDeltaTools: parseBool(env.MCP_EXPOSE_DELTA_TOOLS, false),
    deltaUrl: env.DELTA_URL ?? 'http://localhost:8070',
    deltaApiToken: env.DELTA_API_TOKEN,
    exposeAequiTools: parseBool(env.MCP_EXPOSE_AEQUI_TOOLS, false),
    aequiUrl: env.AEQUI_URL ?? 'http://localhost:8060',
    exposeEdgeTools: parseBool(env.MCP_EXPOSE_EDGE_TOOLS, false),
    exposeVoiceTools: parseBool(env.MCP_EXPOSE_VOICE_TOOLS, true),
    exposeShrutiTools: parseBool(env.MCP_EXPOSE_SHRUTI_TOOLS, false),
    shrutiUrl: env.SHRUTI_URL ?? 'http://localhost:8050',
    shrutiApiKey: env.SHRUTI_API_KEY,
    exposeNetworkTools: parseBool(env.MCP_EXPOSE_NETWORK_TOOLS, false),
    allowedNetworkTargets: parseList(env.MCP_ALLOWED_NETWORK_TARGETS),
    netboxUrl: env.NETBOX_URL || undefined,
    netboxToken: env.NETBOX_TOKEN,
    nvdApiKey: env.NVD_API_KEY,
    twingateNetwork: env.TWINGATE_NETWORK,
    twingateApiKey: env.TWINGATE_API_KEY,
    exposePdf: parseBool(env.MCP_EXPOSE_PDF, true),
    exposePdfAdvanced: parseBool(env.MCP_EXPOSE_PDF_ADVANCED, true),
    exposeCharting: parseBool(env.MCP_EXPOSE_CHARTING, true),
    exposeExcalidraw: parseBool(env.MCP_EXPOSE_EXCALIDRAW, true),
    exposeKnowledgeBase: parseBool(env.MCP_EXPOSE_KNOWLEDGE_BASE, false),
    exposeCognitiveMemory: parseBool(env.MCP_EXPOSE_COGNITIVE_MEMORY, false),
    exposeEval: parseBool(env.MCP_EXPOSE_EVAL, false),
    exposeGithubActions: parseBool(env.MCP_EXPOSE_GITHUB_ACTIONS, false),
    exposeJenkins: parseBool(env.MCP_EXPOSE_JENKINS, false),
    jenkinsUrl: env.JENKINS_URL || undefined,
    jenkinsUsername: env.JENKINS_USERNAME,
    jenkinsApiToken: env.JENKINS_API_TOKEN,
    exposeGitlabCi: parseBool(env.MCP_EXPOSE_GITLAB_CI, false),
    gitlabUrl: env.GITLAB_URL || undefined,
    gitlabToken: env.GITLAB_TOKEN,
    exposeNorthflank: parseBool(env.MCP_EXPOSE_NORTHFLANK, false),
    northflankApiKey: env.NORTHFLANK_API_KEY,
  } satisfies Record<Exclude<keyof McpServiceConfig, UnreadSetting>, unknown>;

  const config = McpServiceConfigSchema.parse(raw);
  warnAboutWithheldGroups(env, config);
  return config;
}

/**
 * Enrich a config object with secrets from core's SecretsManager.
 * Env vars take precedence — secrets only fill in missing values.
 * Called once at MCP service startup after loadConfig().
 */
export async function enrichConfigWithSecrets(
  config: McpServiceConfig,
  coreClient: { post: <T>(path: string, body?: unknown) => Promise<T> }
): Promise<McpServiceConfig> {
  const secretNames = MCP_SECRET_MAPPINGS.map((m) => m.secretName);
  try {
    const { secrets } = await coreClient.post<{ secrets: Record<string, string> }>(
      '/api/v1/internal/secrets/resolve',
      { names: secretNames }
    );

    if (!secrets || Object.keys(secrets).length === 0) return config;

    const enriched = { ...config };
    for (const mapping of MCP_SECRET_MAPPINGS) {
      const secretValue = secrets[mapping.secretName];
      if (!secretValue) continue;
      // Env var takes precedence — only fill if the config field is empty/undefined
      const currentValue = (enriched as Record<string, unknown>)[mapping.configKey];
      if (!currentValue) {
        (enriched as Record<string, unknown>)[mapping.configKey] = secretValue;
      }
    }

    return McpServiceConfigSchema.parse(enriched);
  } catch (err) {
    // The environment may hold everything that is needed, so this is not fatal.
    process.stderr.write(
      `[secureyeoman-mcp] Secrets stored in core are not loaded: ${err instanceof Error ? err.message : String(err)}\n`
    );
    return config;
  }
}

function parseBool(value: string | undefined, defaultValue: boolean): boolean {
  if (value === undefined) return defaultValue;
  return value === 'true' || value === '1';
}

function parseList(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseIntSafe(value: string | undefined, defaultValue: number): number {
  if (value === undefined) return defaultValue;
  const parsed = parseInt(value, 10);
  return Number.isNaN(parsed) ? defaultValue : parsed;
}
