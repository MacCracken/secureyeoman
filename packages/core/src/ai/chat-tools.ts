/**
 * The tools of a chat with a personality: which ones a request offers, whether a call
 * may run, and what the model reads of the result. Both chat routes, the one that
 * answers at once and the one that streams, go through here.
 */

import type {
  AIRequest,
  FallbackModelConfig,
  McpToolDef,
  Personality,
  Tool,
  ToolCall,
} from '@secureyeoman/shared';
import type { SecureYeoman } from '../secureyeoman.js';
import type { McpClientManager } from '../mcp/client.js';
import { LOCAL_MCP_NAME } from '../mcp/tool-switches.js';
import { getLogger } from '../logging/logger.js';
import { isAllowedByPolicy, isCreationTool } from '../soul/creation-tools.js';
import { toErrorMessage } from '../utils/errors.js';
import { uuidv7 } from '../utils/crypto.js';
import { isMalformedCall, MALFORMED_CALL } from './providers/oai-compat.js';
import {
  buildMcpToolCatalog,
  cutText,
  fitTools,
  selectMcpToolSchemas,
  type McpToolSelection,
} from './mcp-tool-selection.js';

/**
 * Max character length for tool result content appended to the message array.
 * Prevents a single oversized tool output (e.g. web scrape, large file read)
 * from consuming the entire context window in the agentic tool loop.
 */
const TOOL_RESULT_MAX_CHARS = 16_000;

/** What the model reads of the output of a tool that is not an MCP one. A dynamic tool can return anything. */
export function readToolOutput(output: unknown): string {
  try {
    return truncateToolResult(JSON.stringify(output) ?? 'null');
  } catch (err) {
    return JSON.stringify({ error: `The output cannot be shown: ${toErrorMessage(err)}` });
  }
}

/** Truncate a tool result string, appending an indicator if trimmed. */
export function truncateToolResult(content: string): string {
  if (content.length <= TOOL_RESULT_MAX_CHARS) return content;
  return cutText(content, TOOL_RESULT_MAX_CHARS) + '\n…[truncated — output exceeded 16 000 chars]';
}

export interface ChatTools {
  /** What the requests of this turn offer. */
  tools: Tool[];
  /** The MCP tool behind a name, if this personality may use it. */
  findMcpTool: (name: string) => McpToolDef | undefined;
  /** Whether the name is one of a tool that exists, but that this personality does not have. */
  isWithheld: (name: string) => boolean;
  personalityId?: string;
}

/** For a turn that must not reach any tool. */
export const NO_TOOLS: ChatTools = {
  tools: [],
  findMcpTool: () => undefined,
  isWithheld: () => true,
};

/**
 * Collect the tools for a chat turn. Adds the catalog of the MCP tools to the system
 * message, so that the model knows of those whose schemas are not in the request.
 */
export async function collectChatTools(
  secureYeoman: SecureYeoman,
  turn: {
    personality: Personality | null;
    message: string;
    history?: { role: string; content: string }[];
    messages: AIRequest['messages'];
    fallbacks?: FallbackModelConfig[];
  }
): Promise<ChatTools> {
  const { personality, message, history = [], messages } = turn;
  const body = personality?.body;
  const mcpClient = secureYeoman.getMcpClientManager();
  const mcpStorage = secureYeoman.getMcpStorage();
  const isMcpTool = (name: string) => !!mcpClient?.getAllTools().some((tool) => tool.name === name);

  // Skill, creation and dynamic tools: scoped to this personality, plus the global skills
  const { security } = secureYeoman.getConfig();
  const own = new Map<string, Tool>();
  for (const tool of await secureYeoman.getSoulManager().getActiveTools(personality?.id ?? null)) {
    // Two skills can bring the same tool, and providers refuse a name that comes twice.
    // The name of an MCP tool means that tool: a skill has nothing else to run under it.
    if (!own.has(tool.name) && !isMcpTool(tool.name) && isAllowedByPolicy(tool.name, security)) {
      own.set(tool.name, tool);
    }
  }

  const system = messages[0]?.role === 'system' ? messages[0] : undefined;
  const personalityPrompt = system?.content;

  let mcp: McpToolSelection | undefined;
  let fullSchemas = false;
  if (body?.enabled && mcpClient && mcpStorage) {
    const config = await mcpStorage.getConfig();
    fullSchemas = config.alwaysSendFullSchemas;
    mcp = selectMcpToolSchemas(
      mcpClient.getAllTools(),
      body.selectedServers ?? [],
      { ...config, allowNetBoxWrite: security.allowNetBoxWrite },
      body.mcpFeatures ?? {},
      message,
      history,
      personalityPrompt
    );
    const catalog = buildMcpToolCatalog(mcp.allAllowed);
    if (catalog && system) {
      messages[0] = { role: 'system', content: `${system.content ?? ''}\n\n${catalog}` };
    }
  }

  const wanted = [...own.values(), ...(mcp?.schemasToSend ?? [])];
  const tools = fitTools(
    wanted,
    secureYeoman.getAIClient().getToolLimit(turn.fallbacks),
    { message, history, personalityPrompt },
    // Its own tools, and those of the servers it has selected
    (name) => own.has(name) || mcp?.sources.get(name)?.serverName !== LOCAL_MCP_NAME,
    getLogger().child({ component: 'chat-tools' })
  );

  if (mcp) {
    void secureYeoman.getAuditChain().record({
      event: 'mcp_tools_selected',
      level: 'debug',
      message: 'MCP tool schemas selected for chat request',
      metadata: {
        tools_available_count: mcp.allAllowed.length,
        tools_sent_count: tools.filter(({ name }) => !own.has(name)).length,
        tools_left_out_count: wanted.length - tools.length,
        full_schemas: fullSchemas,
        personalityId: personality?.id,
      },
    });
  }

  const findMcpTool = (name: string) => mcp?.sources.get(name);
  return {
    tools,
    findMcpTool,
    isWithheld: (name) =>
      !own.has(name) &&
      !findMcpTool(name) &&
      (isCreationTool(name) ||
        isMcpTool(name) ||
        // With a body, one that was registered in this very turn may run
        (!body?.enabled && !!secureYeoman.getDynamicToolManager?.()?.has(name))),
    personalityId: personality?.id,
  };
}

/**
 * Why a call must not run, or null if it may: it is not readable, the personality does not
 * have the tool or is stopped, or the active intent forbids it (Phase 48: hard boundaries,
 * policies, authorized actions).
 */
export async function refuseToolCall(
  secureYeoman: SecureYeoman,
  { isWithheld, findMcpTool, personalityId }: ChatTools,
  toolCall: ToolCall
): Promise<string | null> {
  const { name } = toolCall;
  if (isMalformedCall(toolCall)) return MALFORMED_CALL;

  // The model can name a tool that was not in the request, by a guess or because a text told it to
  if (isWithheld(name)) return `[BLOCKED] Tool '${name}' is not enabled for this personality.`;

  // executeCreationTool looks at the kill switch for the other tools. Read anew each time:
  // it is there to be pressed while a turn runs.
  if (personalityId && findMcpTool(name)) {
    const current = await secureYeoman.getSoulManager().getPersonality(personalityId);
    if (current?.body?.resourcePolicy?.emergencyStop) {
      return '[BLOCKED] Emergency stop is active for this personality. A human has to lift it in Body → Resources.';
    }
  }

  const intentManager = secureYeoman.getIntentManager?.();
  if (!intentManager) return null;
  const blocked = (event: string, message: string, metadata: Record<string, unknown>) =>
    void secureYeoman.getAuditChain().record({ event, level: 'warn', message, metadata });

  // 1. Hard boundary check — always-block, outermost gate
  const boundary = await intentManager.checkHardBoundaries(`call tool: ${name}`, name);
  if (!boundary.allowed) {
    blocked('intent_boundary_violated', `Hard boundary blocked tool: ${name}`, {
      boundaryId: boundary.violated?.id,
      tool: name,
    });
    return `[BLOCKED] Hard boundary violated: ${boundary.violated?.rationale ?? boundary.violated?.rule ?? 'boundary rule'}`;
  }

  // 2. Policy check — 'warn' is in the enforcement log already and goes on; 'block' halts
  const policy = await intentManager.checkPolicies(`call tool: ${name}`, name);
  if (policy.action === 'block') {
    return `[BLOCKED] Policy: ${policy.violated?.rule ?? 'policy rule'}`;
  }

  // 3. Authorized tool check — if active intent restricts mcpTools
  const permitted = intentManager.getPermittedMcpTools();
  if (permitted !== null && !permitted.has(name)) {
    blocked('intent_action_blocked', `Unauthorized tool call blocked: ${name}`, { tool: name });
    return `[BLOCKED] Tool '${name}' is not in the authorized actions list for active goals.`;
  }
  return null;
}

/** What the model reads of an MCP result: its texts, without the envelope, and no binary data. */
export function readMcpResult(result: unknown): string {
  const content = (result as { content?: unknown } | null)?.content;
  if (!Array.isArray(content)) {
    return typeof result === 'string' ? result : (JSON.stringify(result) ?? '');
  }
  return content
    .map((part: { type?: string; text?: string; mimeType?: string; data?: string }) => {
      if (typeof part.text === 'string') return part.text;
      if (typeof part.data === 'string') {
        return `[${part.type ?? 'data'}: ${part.mimeType ?? 'unknown type'}, ${part.data.length} characters of base64, not shown]`;
      }
      return JSON.stringify(part);
    })
    .join('\n');
}

/**
 * Run a tool that the assistant calls, and tell the event subscriptions. By its name only:
 * what goes in and comes out can be anything that the user has.
 */
export async function reportToolCall<T extends { isError?: boolean }>(
  secureYeoman: SecureYeoman,
  toolName: string,
  personalityId: string | undefined,
  run: () => Promise<T>
): Promise<T> {
  const publish = secureYeoman.getEventDispatcher?.()?.publish;
  const call = { callId: uuidv7(), toolName, personalityId: personalityId ?? null };
  publish?.('tool.called', call);
  const startedAt = Date.now();
  const done = (isError: boolean) =>
    publish?.(isError ? 'tool.failed' : 'tool.completed', {
      ...call,
      durationMs: Date.now() - startedAt,
    });
  try {
    const result = await run();
    done(result.isError === true);
    return result;
  } catch (err) {
    done(true);
    throw err;
  }
}

export interface McpToolOutcome {
  content: string;
  isError: boolean;
}

/**
 * Call an MCP tool, for the personality of a chat or for the one that the running code acts
 * for. A tool that fails says so in an answer that is otherwise a good one.
 */
export async function runMcpTool(
  mcpClient: McpClientManager,
  tool: McpToolDef,
  args: Record<string, unknown> | undefined,
  personalityId?: string
): Promise<McpToolOutcome> {
  try {
    const result = await mcpClient.callTool(tool.serverId, tool.name, args ?? {}, personalityId);
    return {
      content: truncateToolResult(readMcpResult(result)),
      isError: (result as { isError?: boolean } | null)?.isError === true,
    };
  } catch (err) {
    // The message can hold the whole answer of the server
    return {
      content: JSON.stringify({ error: truncateToolResult(toErrorMessage(err)) }),
      isError: true,
    };
  }
}
