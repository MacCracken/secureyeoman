/**
 * Which MCP tools a request offers to the model.
 *
 * First what is allowed: the operator's switches and those of the personality. Then what
 * matters for the request, so that not every schema is sent with every message. At last
 * what fits, because the providers limit the number of tools.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { McpToolDef, Tool } from '@secureyeoman/shared';
import type { SecureLogger } from '../logging/logger.js';
import type { SoulManager } from '../soul/manager.js';
import {
  isToolOnForPersonality,
  switchedOnTools,
  LOCAL_MCP_NAME,
  type OperatorSwitches,
  type PersonalitySwitches,
} from '../mcp/tool-switches.js';

/** Max character length for tool descriptions sent in schemas. */
const TOOL_DESCRIPTION_MAX_CHARS = 200;

/**
 * Keywords that imply the user is likely to need tools from a given group.
 * Used by selectMcpToolSchemas() to decide which full JSON schemas to include.
 * Matching is case-insensitive substring search against the current message.
 *
 * Phase 72 — MCP Tool Context Optimization.
 */
const TOOL_GROUP_KEYWORDS: Record<string, string[]> = {
  git: [
    'git',
    'commit',
    'branch',
    'merge',
    'diff',
    'checkout',
    'stash',
    'pull request',
    'rebase',
    'blame',
    'log',
  ],
  github_api: [
    'github',
    'repo',
    'repository',
    'fork',
    'ssh key',
    'issue',
    'pr',
    'pull request',
    'push',
    'clone',
  ],
  fs: [
    'file',
    'directory',
    'folder',
    'path',
    'read file',
    'write file',
    'delete file',
    'list files',
    'mkdir',
  ],
  web_scrape: ['scrape', 'crawl', 'fetch url', 'fetch page', 'extract', 'parse html', 'web page'],
  web_search: ['search', 'google', 'look up', 'find online', 'search the web', 'web search'],
  browser: ['browser', 'chrome', 'screenshot', 'click', 'navigate', 'selenium', 'playwright'],
  gmail: ['email', 'gmail', 'inbox', 'compose', 'send email', 'message', 'mail', 'attachment'],
  twitter: ['twitter', 'tweet', 'post', 'mention', 'timeline', 'retweet', 'like', 'social media'],
  github_connected: [
    'github',
    'repo',
    'repository',
    'fork',
    'ssh',
    'issue',
    'pull request',
    'push',
    'clone',
    'star',
  ],
  network: [
    'network',
    'device',
    'topology',
    'ping',
    'traceroute',
    'vlan',
    'bgp',
    'ospf',
    'arp',
    'interface',
    'firewall',
    'acl',
  ],
  twingate: ['twingate', 'vpn', 'zero trust', 'network access', 'remote access'],
  security: [
    'scan',
    'nmap',
    'sqlmap',
    'nuclei',
    'gobuster',
    'hydra',
    'vulnerability',
    'pentest',
    'bruteforce',
    'security audit',
  ],
  ollama: ['ollama', 'model', 'pull model', 'delete model', 'local model', 'llm'],
};

/** The group of a tool of the YEOMAN MCP service; null for the core tools. */
const TOOL_GROUPS: [RegExp, string][] = [
  [/^(git|github_(pr|issue|repo))_/, 'git'],
  [/^github_/, 'github_api'],
  [/^fs_/, 'fs'],
  [/^web_(scrape|extract_structured$|fetch_markdown$)/, 'web_scrape'],
  [/^web_search/, 'web_search'],
  [/^browser_/, 'browser'],
  [/^gmail_/, 'gmail'],
  [/^twitter_/, 'twitter'],
  [/^(network|netbox|nvd|subnet|wildcard|pcap)_/, 'network'],
  [/^twingate_/, 'twingate'],
  [/^(sec|nmap|sqlmap|nuclei|gobuster|hydra)_/, 'security'],
  [/^ollama_/, 'ollama'],
];

function toolGroupName(name: string): string | null {
  return TOOL_GROUPS.find(([names]) => names.test(name))?.[1] ?? null;
}

/**
 * Build a compact MCP tool catalog block for the system prompt.
 * Lists enabled tool names + one-line descriptions grouped by feature area.
 * This tells the AI what tools exist without sending full JSON schemas.
 *
 * Phase 72 — catalog mode.
 */
export function buildMcpToolCatalog(tools: Tool[]): string {
  if (tools.length === 0) return '';

  const groups: Record<string, string[]> = {};
  for (const tool of tools) {
    const group = toolGroupName(tool.name) ?? 'core';
    if (!groups[group]) groups[group] = [];
    const desc = tool.description ? `: ${tool.description.split('.')[0]}` : '';
    groups[group].push(`\`${tool.name}\`${desc}`);
  }

  const GROUP_LABELS: Record<string, string> = {
    core: 'Core (Brain, Tasks, System, Soul)',
    git: 'Git / GitHub CLI',
    github_api: 'GitHub API (OAuth)',
    fs: 'Filesystem',
    web_scrape: 'Web Scraping',
    web_search: 'Web Search',
    browser: 'Browser Automation',
    gmail: 'Gmail',
    twitter: 'Twitter',
    network: 'Network Tools',
    twingate: 'Twingate',
    security: 'Security Toolkit',
    ollama: 'Ollama Model Management',
  };

  const lines: string[] = [
    '## Available MCP Tools',
    'Full tool schemas are loaded on-demand based on conversation context. All listed tools are available to call.',
  ];
  for (const [group, entries] of Object.entries(groups)) {
    const label = GROUP_LABELS[group] ?? group;
    lines.push(`\n**${label}** (${entries.length}): ${entries.join(', ')}`);
  }
  return lines.join('\n');
}

/** The tools of the gateway itself, ahead of those of the products around it. */
const CORE_TOOL = /^(knowledge|memory|task|system|integration|personality|skill|audit|workflow)_/;

/** Providers take no other characters in the name of a tool. */
export function toModelName(name: string): string {
  return name.replace(/[^\w-]/g, '_').slice(0, 64);
}

/** Cut a text, but not through the middle of a character: providers refuse half of one. */
export function cutText(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max).replace(/[\uD800-\uDBFF]$/, '');
}

function toModelTool(name: string, { description, inputSchema }: McpToolDef): Tool {
  const raw = inputSchema ?? {};
  return {
    name,
    description:
      description && description.length > TOOL_DESCRIPTION_MAX_CHARS
        ? cutText(description, TOOL_DESCRIPTION_MAX_CHARS - 1) + '…'
        : description || undefined,
    // Providers refuse a schema without a type, which a tool without arguments can have.
    parameters: raw.type ? raw : { type: 'object', properties: {}, ...(raw as object) },
  };
}

/** What the body of a personality says about MCP tools. */
export interface PersonalityTools {
  selectedServers: string[];
  mcpFeatures: PersonalitySwitches;
}

/** A personality at work, and the tools that it has. */
export interface ActingPersonality extends PersonalityTools {
  id: string;
}

/**
 * The personality that the running code works for. The agents started in there, also those
 * of a swarm or a workflow, get no MCP tool that this personality does not have.
 */
export const actingPersonality = new AsyncLocalStorage<ActingPersonality>();

/** The personality as it is now. One that is gone or has no body has no tools. */
export async function loadActingPersonality(
  soulManager: Pick<SoulManager, 'getPersonality'>,
  id: string
): Promise<ActingPersonality> {
  const body = (await soulManager.getPersonality(id))?.body;
  return {
    id,
    selectedServers: body?.selectedServers ?? [],
    mcpFeatures: body?.mcpFeatures ?? {},
  };
}

/**
 * The tools that may be offered and run, by the name that the model gets. Those of the
 * YEOMAN service need the operator's switch and the personality's; those of another
 * server need the personality to have selected it. Without a personality (a sub-agent
 * that the operator starts) the operator's switches decide alone.
 *
 * Providers refuse a request with two tools of one name, or with a name of other
 * characters than these, which an external server can well have.
 */
export function allowedMcpTools(
  tools: McpToolDef[],
  operator: OperatorSwitches,
  personality?: PersonalityTools
): Map<string, McpToolDef> {
  const allowed = new Map<string, McpToolDef>();
  for (const tool of switchedOnTools(tools, operator)) {
    // The personality editor stores the ids of the servers, older personalities have names.
    const forPersonality =
      !personality ||
      (tool.serverName === LOCAL_MCP_NAME
        ? isToolOnForPersonality(tool.name, personality.mcpFeatures)
        : personality.selectedServers.some((s) => s === tool.serverName || s === tool.serverId));
    const name = toModelName(tool.name);
    if (forPersonality && !allowed.has(name)) allowed.set(name, tool);
  }
  return allowed;
}

export function filterMcpTools(
  allMcpTools: McpToolDef[],
  selectedServers: string[],
  globalConfig: OperatorSwitches,
  perPersonality: PersonalitySwitches
): Tool[] {
  const allowed = allowedMcpTools(allMcpTools, globalConfig, {
    selectedServers,
    mcpFeatures: perPersonality,
  });
  return [...allowed].map(([name, tool]) => toModelTool(name, tool));
}

/** What decides which of the allowed tools matter for a request. */
export interface ToolContext {
  message: string;
  history?: { role: string; content: string }[];
  /** The prompt of the personality, whose words count like the user's. */
  personalityPrompt?: string;
}

/** Tells whether a text has the name of a tool in it. */
function namedIn(...texts: (string | undefined)[]): (name: string) => boolean {
  const words = new Set(
    texts.flatMap((text) => [
      ...(text?.match(/[\w-]+/g) ?? []),
      // As its server calls it, with characters that the model's name for it does not have
      ...(text?.match(/\w[\w.:/-]*\w/g) ?? []).map(toModelName),
    ])
  );
  return (name) => words.has(name);
}

/** Tells whether the message, or what the assistant said lately, is about a group of tools. */
function relevantGroups({ message, history = [] }: ToolContext): (group: string) => boolean {
  const texts = [
    message,
    ...history
      .slice(-20)
      .filter(({ role }) => role === 'assistant')
      .map(({ content }) => content),
  ].map((text) => text.toLowerCase());
  return (group) =>
    !!TOOL_GROUP_KEYWORDS[group]?.some((word) => texts.some((text) => text.includes(word)));
}

export interface McpToolSelection {
  /** The tools whose schemas go into the request. */
  schemasToSend: Tool[];
  /** Every tool that may be called; the catalog in the system prompt names them. */
  allAllowed: Tool[];
  /** Where to call a tool, by the name that the model has for it. */
  sources: Map<string, McpToolDef>;
}

/** The schemas for a request: core tools, the groups it is about, and every tool that is named. */
export function selectForContext(
  sources: Map<string, McpToolDef>,
  sendAll: boolean,
  context: ToolContext
): McpToolSelection {
  const allAllowed = [...sources].map(([name, tool]) => toModelTool(name, tool));
  if (sendAll) return { schemasToSend: allAllowed, allAllowed, sources };

  const isRelevant = relevantGroups(context);
  const isNamed = namedIn(context.message, context.personalityPrompt);
  const schemasToSend = allAllowed.filter(({ name }) => {
    const group = toolGroupName(name);
    return (
      group === null ||
      sources.get(name)?.serverName !== LOCAL_MCP_NAME ||
      isRelevant(group) ||
      isNamed(name)
    );
  });
  return { schemasToSend, allAllowed, sources };
}

export function selectMcpToolSchemas(
  allMcpTools: McpToolDef[],
  selectedServers: string[],
  globalConfig: OperatorSwitches,
  perPersonality: PersonalitySwitches,
  currentMessage: string,
  history: { role: string; content: string }[],
  personalityPrompt?: string
): McpToolSelection {
  return selectForContext(
    allowedMcpTools(allMcpTools, globalConfig, {
      selectedServers,
      mcpFeatures: perPersonality,
    }),
    globalConfig.alwaysSendFullSchemas,
    { message: currentMessage, history, personalityPrompt }
  );
}

/** How many words of its name a tool shares with the message, with or without a plural s. */
function wordsShared(name: string, message: Set<string>): number {
  return name
    .toLowerCase()
    .split(/[_-]/)
    .filter(
      (word) => message.has(word) || message.has(`${word}s`) || message.has(word.slice(0, -1))
    ).length;
}

/**
 * The tools that a request can hold, in their order. What it leaves out if they are too
 * many is what matters least: a tool that the user names stays first of all, then one
 * that the personality or the conversation names, then those that the message is about,
 * then the ones that `isChosen` tells were picked for this personality, then the core
 * tools. The same input always gives the same tools: the name decides between equals, as
 * the tools of a server come out of the database in any order after a restart.
 */
export function fitTools(
  tools: Tool[],
  limit: number,
  context: ToolContext,
  isChosen: (name: string) => boolean,
  logger: SecureLogger
): Tool[] {
  const leftOut = tools.length - limit;
  if (leftOut <= 0) return tools;

  const isNamed = namedIn(context.message);
  const isNamedEarlier = namedIn(
    context.personalityPrompt,
    ...(context.history ?? []).map(({ content }) => content)
  );
  const isRelevant = relevantGroups(context);
  const message = new Set(context.message.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []);

  const ranked = tools.map((tool, index) => {
    const shared = wordsShared(tool.name, message);
    const group = toolGroupName(tool.name);
    const rank = isNamed(tool.name)
      ? 0
      : isNamedEarlier(tool.name)
        ? 1
        : shared > 0 || (group !== null && isRelevant(group))
          ? 2
          : isChosen(tool.name)
            ? 3
            : CORE_TOOL.test(tool.name)
              ? 4
              : 5;
    return { tool, index, shared, rank };
  });
  ranked.sort(
    (a, b) => a.rank - b.rank || b.shared - a.shared || (a.tool.name < b.tool.name ? -1 : 1)
  );
  logger.info(
    { limit, leftOut, names: ranked.slice(limit).map(({ tool }) => tool.name) },
    `Left ${leftOut} tools out of the request, the provider takes at most ${limit}`
  );
  return ranked
    .slice(0, limit)
    .sort((a, b) => a.index - b.index)
    .map(({ tool }) => tool);
}
