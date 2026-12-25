/**
 * The feature switches of YEOMAN's own MCP service. A tool is offered to a model,
 * and runs, only while every switch that holds it is on: the operator's in the MCP
 * settings, and the one of the personality.
 */

import type { McpFeatures, McpToolDef } from '@secureyeoman/shared';
import type { McpFeatureConfig } from './storage.js';

/** The name under which YEOMAN's own MCP service registers; other servers have no switches. */
export const LOCAL_MCP_NAME = 'YEOMAN MCP';

/** The MCP settings, and what the security policy says about NetBox. */
export type OperatorSwitches = McpFeatureConfig & { allowNetBoxWrite?: boolean };

/** `body.mcpFeatures`, with the two keys that the personality editor saves under other names. */
export type PersonalitySwitches = Partial<McpFeatures> & {
  exposeTwingateTools?: boolean;
  exposeOrgIntentTools?: boolean;
};

type SwitchRow = [
  tools: RegExp,
  operator: keyof OperatorSwitches,
  personality?: keyof PersonalitySwitches,
];

/** Tools can be in several rows. Without a personality switch the operator decides alone. */
const TOOL_SWITCHES: SwitchRow[] = [
  // The first row is the `gh` program, the second the REST API with a connected account.
  [/^(git|github_(pr|issue|repo))_/, 'exposeGit', 'exposeGit'],
  [/^github_(?!(pr|issue|repo)_)/, 'exposeGithub', 'exposeGithub'],
  [/^fs_/, 'exposeFilesystem', 'exposeFilesystem'],
  // Web access is the master switch of the settings page; scraping and search are below it.
  [/^web_/, 'exposeWeb', 'exposeWeb'],
  [/^web_(scrape_|extract_structured$|fetch_markdown$)/, 'exposeWebScraping', 'exposeWebScraping'],
  [/^web_search/, 'exposeWebSearch', 'exposeWebSearch'],
  [/^browser_/, 'exposeBrowser', 'exposeBrowser'],
  [/^desktop_/, 'exposeDesktopControl', 'exposeDesktopControl'],
  [/^(network|netbox|nvd|subnet|wildcard|pcap)_/, 'exposeNetworkTools'],
  [
    /^network_(device|show|config|health|ping|traceroute)/,
    'exposeNetworkTools',
    'exposeNetworkDevices',
  ],
  [
    /^network_(discovery|topology|arp|mac|routing|ospf|bgp|interface|vlan)/,
    'exposeNetworkTools',
    'exposeNetworkDiscovery',
  ],
  [/^network_(acl|aaa|port|stp|software)/, 'exposeNetworkTools', 'exposeNetworkAudit'],
  [/^netbox_/, 'allowNetBoxWrite', 'exposeNetBox'],
  [/^nvd_/, 'exposeNetworkTools', 'exposeNvd'],
  [/^(subnet|wildcard|pcap)_/, 'exposeNetworkTools', 'exposeNetworkUtils'],
  [/^twingate_/, 'exposeTwingateTools', 'exposeTwingate'],
  [/^gmail_/, 'exposeGmail', 'exposeGmail'],
  [/^twitter_/, 'exposeTwitter', 'exposeTwitter'],
  [/^intent_/, 'exposeOrgIntentTools', 'exposeOrgIntentTools'],
  [/^kb_/, 'exposeKnowledgeBase'],
  [/^docker_/, 'exposeDockerTools', 'exposeDocker'],
  [/^gha_/, 'exposeGithubActions', 'exposeCicd'],
  [/^jenkins_/, 'exposeJenkins', 'exposeCicd'],
  [/^gitlab_/, 'exposeGitlabCi', 'exposeCicd'],
  [/^northflank_/, 'exposeNorthflank', 'exposeCicd'],
  [/^agnostic_/, 'exposeAgnosticTools'],
  [/^agnos_/, 'exposeAgnosTools'],
  [/^(bullshift|trading|market)_/, 'exposeBullshiftTools', 'exposeBullshift'],
  [/^photisnadi_/, 'exposePhotisnadiTools', 'exposePhotisnadi'],
  [/^ifran_/, 'exposeIfranTools', 'exposeIfran'],
  [/^delta_/, 'exposeDeltaTools', 'exposeDelta'],
  [/^edge_/, 'exposeEdgeTools', 'exposeEdge'],
  [/^voice_/, 'exposeVoiceTools', 'exposeVoice'],
  [/^shruti_/, 'exposeShrutiTools'],
  [/^sec_/, 'exposeSecurityTools'],
  [/^terminal_/, 'exposeTerminal', 'exposeTerminal'],
];

/** Whether the operator has the tool switched on; a tool without a switch always is. */
export function isToolSwitchedOn(name: string, operator: OperatorSwitches): boolean {
  return TOOL_SWITCHES.every(([tools, key]) => operator[key] || !tools.test(name));
}

/** The tools that the operator has switched on; those of other servers all are. */
export function switchedOnTools(tools: McpToolDef[], operator: OperatorSwitches): McpToolDef[] {
  return tools.filter(
    ({ name, serverName }) => serverName !== LOCAL_MCP_NAME || isToolSwitchedOn(name, operator)
  );
}

/** Whether the personality has the tool switched on; one without a switch always is. */
export function isToolOnForPersonality(name: string, personality: PersonalitySwitches): boolean {
  return TOOL_SWITCHES.every(
    ([tools, , key]) =>
      !key ||
      !tools.test(name) ||
      personality[key] ||
      (key === 'exposeTwingate' && personality.exposeTwingateTools)
  );
}
