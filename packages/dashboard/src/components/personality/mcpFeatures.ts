import type { PersonalityMcpFeatures } from '../../types';

/**
 * The tool families that have a switch in the editor. Not those that the MCP service offers
 * nobody: WITHHELD_GROUPS in packages/mcp/src/config/config.ts.
 */
const SWITCHES = [
  'exposeGit',
  'exposeFilesystem',
  'exposeWeb',
  'exposeWebScraping',
  'exposeWebSearch',
  'exposeBrowser',
  'exposeNetworkDevices',
  'exposeNetworkDiscovery',
  'exposeNetworkAudit',
  'exposeNetBox',
  'exposeNvd',
  'exposeNetworkUtils',
  'exposeGmail',
  'exposeTwitter',
  'exposeGithub',
  'exposeDocker',
  'exposeCicd',
  'exposeBullshift',
  'exposePhotisnadi',
  'exposeIfran',
  'exposeDelta',
  'exposeVoice',
  'exposeEdge',
] as const;

export type McpFeatureSwitches = Record<(typeof SWITCHES)[number], boolean>;

/** The switches of a stored personality; off where it has none. */
export function toSwitches(stored: PersonalityMcpFeatures = {}): McpFeatureSwitches {
  return Object.fromEntries(
    SWITCHES.map((key) => [key, stored[key] ?? false])
  ) as McpFeatureSwitches;
}

/** What to store: `stored` may hold features set over the API that have no switch here. */
export function withSwitches(
  stored: PersonalityMcpFeatures | undefined,
  switches: McpFeatureSwitches
): PersonalityMcpFeatures {
  return { ...stored, ...switches };
}
