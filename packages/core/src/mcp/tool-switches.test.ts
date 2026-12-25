import { describe, it, expect } from 'vitest';
import type { McpToolDef } from '@secureyeoman/shared';
import { allowedMcpTools } from '../ai/mcp-tool-selection.js';
import {
  LOCAL_MCP_NAME,
  switchedOnTools,
  type OperatorSwitches,
  type PersonalitySwitches,
} from './tool-switches.js';

const tool = (name: string, serverName = LOCAL_MCP_NAME) =>
  ({ name, serverName, serverId: serverName, description: '', inputSchema: {} }) as McpToolDef;

const operatorWith = (...keys: string[]) =>
  Object.fromEntries(keys.map((key) => [key, true])) as unknown as OperatorSwitches;
const personalityWith = (...keys: string[]) =>
  Object.fromEntries(keys.map((key) => [key, true])) as PersonalitySwitches;

/** Whether a chat offers the tool. */
const offers = (name: string, operator: string[], personality: string[]) =>
  allowedMcpTools([tool(name)], operatorWith(...operator), {
    selectedServers: [],
    mcpFeatures: personalityWith(...personality),
  }).size === 1;

describe('switches of the YEOMAN tools', () => {
  it.each([
    ['git_log', ['exposeGit'], ['exposeGit']],
    ['github_pr_list', ['exposeGit'], ['exposeGit']],
    ['github_profile', ['exposeGithub'], ['exposeGithub']],
    ['fs_read', ['exposeFilesystem'], ['exposeFilesystem']],
    ['browser_click', ['exposeBrowser'], ['exposeBrowser']],
    ['desktop_click', ['exposeDesktopControl'], ['exposeDesktopControl']],
    ['network_ping', ['exposeNetworkTools'], ['exposeNetworkDevices']],
    ['network_topology_map', ['exposeNetworkTools'], ['exposeNetworkDiscovery']],
    ['network_acl_audit', ['exposeNetworkTools'], ['exposeNetworkAudit']],
    ['nvd_search', ['exposeNetworkTools'], ['exposeNvd']],
    ['subnet_calculator', ['exposeNetworkTools'], ['exposeNetworkUtils']],
    ['netbox_devices', ['exposeNetworkTools', 'allowNetBoxWrite'], ['exposeNetBox']],
    ['twingate_resources_list', ['exposeTwingateTools'], ['exposeTwingate']],
    // The personality editor saves the switch under this name
    ['twingate_resources_list', ['exposeTwingateTools'], ['exposeTwingateTools']],
    ['gmail_send', ['exposeGmail'], ['exposeGmail']],
    ['twitter_post', ['exposeTwitter'], ['exposeTwitter']],
    ['intent_signal_read', ['exposeOrgIntentTools'], ['exposeOrgIntentTools']],
    ['docker_ps', ['exposeDockerTools'], ['exposeDocker']],
    ['gha_list_runs', ['exposeGithubActions'], ['exposeCicd']],
    ['jenkins_list_jobs', ['exposeJenkins'], ['exposeCicd']],
    ['gitlab_list_pipelines', ['exposeGitlabCi'], ['exposeCicd']],
    ['northflank_list_services', ['exposeNorthflank'], ['exposeCicd']],
    ['bullshift_health', ['exposeBullshiftTools'], ['exposeBullshift']],
    ['trading_submit_order', ['exposeBullshiftTools'], ['exposeBullshift']],
    ['photisnadi_list_tasks', ['exposePhotisnadiTools'], ['exposePhotisnadi']],
    ['ifran_list_models', ['exposeIfranTools'], ['exposeIfran']],
    ['delta_list_repos', ['exposeDeltaTools'], ['exposeDelta']],
    ['edge_list', ['exposeEdgeTools'], ['exposeEdge']],
    ['voice_profile_list', ['exposeVoiceTools'], ['exposeVoice']],
    ['terminal_execute', ['exposeTerminal'], ['exposeTerminal']],
    ['web_scrape_html', ['exposeWeb', 'exposeWebScraping'], ['exposeWeb', 'exposeWebScraping']],
    ['web_fetch_markdown', ['exposeWeb', 'exposeWebScraping'], ['exposeWeb', 'exposeWebScraping']],
    ['web_search_batch', ['exposeWeb', 'exposeWebSearch'], ['exposeWeb', 'exposeWebSearch']],
  ])('%s needs %j of the operator and %j of the personality', (name, operator, personality) => {
    expect(offers(name, operator, personality)).toBe(true);
    for (const key of operator) {
      const others = operator.filter((other) => other !== key);
      expect(offers(name, others, personality)).toBe(false);
      // The list of discovered tools goes by the same rule
      expect(switchedOnTools([tool(name)], operatorWith(...others))).toEqual([]);
    }
    for (const key of personality) {
      const others = personality.filter((other) => other !== key);
      expect(offers(name, operator, others)).toBe(false);
    }
    expect(switchedOnTools([tool(name)], operatorWith(...operator))).toHaveLength(1);
  });

  it.each([
    ['kb_search', 'exposeKnowledgeBase'],
    ['agnostic_health', 'exposeAgnosticTools'],
    ['agnos_status', 'exposeAgnosTools'],
    ['shruti_play', 'exposeShrutiTools'],
    ['sec_nmap', 'exposeSecurityTools'],
  ])('%s is a matter of the operator alone', (name, key) => {
    expect(offers(name, [key], [])).toBe(true);
    expect(offers(name, [], [])).toBe(false);
  });

  it('does not hold the core tools, nor those of other servers', () => {
    expect(offers('brain_search', [], [])).toBe(true);
    expect(switchedOnTools([tool('docker_ps', 'other')], operatorWith())).toHaveLength(1);
  });
});
