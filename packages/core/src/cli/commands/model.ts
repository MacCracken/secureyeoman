/**
 * Model Command — View and manage AI model configuration.
 */

import type { Personality } from '@secureyeoman/shared';
import type { AvailableModel } from '../../ai/cost-calculator.js';
import type { Command, CommandContext } from '../router.js';
import {
  extractFlag,
  extractBoolFlag,
  extractCommonFlags,
  apiCall,
  apiErrorMessage,
  authHeaders,
  connectionError,
  findPersonality,
  unwrap,
} from '../utils.js';
import { errorToString } from '../../utils/errors.js';

const USAGE = `
Usage: secureyeoman model [--url URL] [--token TOKEN] [--json] <action> [args]

Actions:
  info                                          Show current model (provider, model, maxTokens, temperature)
  list [--provider PROV]                        List available models (optionally filter by provider)
  switch <provider> <model>                     Switch model for this session only (transient)
  default get                                   Show the persistent model default
  default set <provider> <model>                Set persistent model default (survives restarts)
  default clear                                 Remove persistent model default
  pull <model>                                  Pull an Ollama model (streams progress)
  rm <model>                                    Remove an Ollama model
  personality-fallbacks get [--personality-id ID]                    Show fallback list for a personality
  personality-fallbacks set [--personality-id ID] <prov/model> ...   Set ordered fallback list (max 5)
  personality-fallbacks clear [--personality-id ID]                  Clear fallback list

Options:
  --url <url>              Server URL (default: http://127.0.0.1:18789)
  --token <token>          Auth token (default: SECUREYEOMAN_TOKEN)
  --json                   Output raw JSON
  --provider <prov>        Filter provider (for list)
  --personality-id <id>    Target personality ID or name (defaults to active)
  -h, --help               Show this help
`;

export const modelCommand: Command = {
  name: 'model',
  description: 'View and manage AI model configuration',
  usage: 'secureyeoman model <action> [options]',

  async run(ctx: CommandContext): Promise<number> {
    let argv = ctx.argv;

    const helpResult = extractBoolFlag(argv, 'help', 'h');
    if (helpResult.value || argv.length === 0) {
      ctx.stdout.write(USAGE + '\n');
      return 0;
    }
    argv = helpResult.rest;

    // Extract shared flags
    const { baseUrl, token, json: jsonOutput, rest: argvRest } = extractCommonFlags(argv);
    argv = argvRest;
    const providerResult = extractFlag(argv, 'provider');
    argv = providerResult.rest;
    const personalityIdResult = extractFlag(argv, 'personality-id');
    argv = personalityIdResult.rest;

    const filterProvider = providerResult.value;
    const personalityId = personalityIdResult.value;

    const action = argv[0];
    const actionArgs = argv.slice(1);

    try {
      switch (action) {
        case 'info':
          return await modelInfo(ctx, baseUrl, token, jsonOutput);
        case 'list':
          return await modelList(ctx, baseUrl, token, jsonOutput, filterProvider);
        case 'switch':
          return await modelSwitch(ctx, baseUrl, token, jsonOutput, actionArgs);
        case 'default':
          return await modelDefault(ctx, baseUrl, token, jsonOutput, actionArgs);
        case 'pull':
          return await ollamaPull(ctx, baseUrl, token, jsonOutput, actionArgs);
        case 'rm':
          return await ollamaRm(ctx, baseUrl, token, jsonOutput, actionArgs);
        case 'personality-fallbacks':
          return await personalityFallbacks(
            ctx,
            baseUrl,
            token,
            jsonOutput,
            personalityId,
            actionArgs
          );
        default:
          ctx.stderr.write(`Unknown action: ${String(action)}\n`);
          ctx.stderr.write(USAGE + '\n');
          return 1;
      }
    } catch (err) {
      ctx.stderr.write(`${errorToString(err)}\n`);
      return 1;
    }
  },
};

// ── info ──────────────────────────────────────────────────────────────

async function modelInfo(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  json: boolean
): Promise<number> {
  const result = await apiCall(baseUrl, '/api/v1/model/info', { token });
  if (!result.ok) {
    ctx.stderr.write(`Failed to get model info: ${apiErrorMessage(result)}\n`);
    return 1;
  }

  const data = result.data as {
    current: { provider: string; model: string; maxTokens: number; temperature: number | null };
  };

  if (json) {
    ctx.stdout.write(JSON.stringify(data.current, null, 2) + '\n');
    return 0;
  }

  const cur = data.current;
  ctx.stdout.write(`Provider:     ${cur.provider}\n`);
  ctx.stdout.write(`Model:        ${cur.model}\n`);
  ctx.stdout.write(`Max Tokens:   ${String(cur.maxTokens)}\n`);
  ctx.stdout.write(`Temperature:  ${String(cur.temperature ?? 'default of the provider')}\n`);
  return 0;
}

// ── list ──────────────────────────────────────────────────────────────

async function modelList(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  json: boolean,
  filterProvider: string | undefined
): Promise<number> {
  const result = await apiCall(baseUrl, '/api/v1/model/info', { token });
  if (!result.ok) {
    ctx.stderr.write(`Failed to get model info: ${apiErrorMessage(result)}\n`);
    return 1;
  }

  const { available } = result.data as { available: Record<string, AvailableModel[]> };
  const providers = filterProvider
    ? Object.fromEntries(Object.entries(available).filter(([p]) => p === filterProvider))
    : available;

  if (json) {
    ctx.stdout.write(JSON.stringify(providers, null, 2) + '\n');
    return 0;
  }

  if (Object.keys(providers).length === 0) {
    const whose = filterProvider ? ` of ${filterProvider}` : '';
    ctx.stdout.write(`No models${whose} available. Is the provider configured?\n`);
    return 0;
  }

  // sy-core sends null for a price it does not know.
  const price = (value: number | null, direction: string) =>
    typeof value === 'number' ? [`$${value.toFixed(4)}/MTok ${direction}`] : [];
  for (const [provider, models] of Object.entries(providers)) {
    ctx.stdout.write(`\n${provider}:\n`);
    for (const { model, inputPer1M, outputPer1M } of models) {
      const prices = [...price(inputPer1M, 'in'), ...price(outputPer1M, 'out')].join(', ');
      ctx.stdout.write(`  ${model}${prices ? `  (${prices})` : ''}\n`);
    }
  }
  return 0;
}

// ── switch ────────────────────────────────────────────────────────────

async function modelSwitch(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  json: boolean,
  args: string[]
): Promise<number> {
  const [provider, model] = args;
  if (!provider || !model) {
    ctx.stderr.write('Usage: secureyeoman model switch <provider> <model>\n');
    return 1;
  }

  const result = await apiCall(baseUrl, '/api/v1/model/switch', {
    method: 'POST',
    body: { provider, model },
    token,
  });

  if (!result.ok) {
    ctx.stderr.write(`Failed to switch model: ${apiErrorMessage(result)}\n`);
    return 1;
  }

  if (json) {
    ctx.stdout.write(JSON.stringify(result.data, null, 2) + '\n');
    return 0;
  }

  ctx.stdout.write(`Model switched to ${provider}/${model} (session only)\n`);
  return 0;
}

// ── default ───────────────────────────────────────────────────────────

async function modelDefault(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  json: boolean,
  args: string[]
): Promise<number> {
  const sub = args[0];
  const subArgs = args.slice(1);

  switch (sub) {
    case 'get':
      return await defaultGet(ctx, baseUrl, token, json);
    case 'set':
      return await defaultSet(ctx, baseUrl, token, json, subArgs);
    case 'clear':
      return await defaultClear(ctx, baseUrl, token, json);
    default:
      ctx.stderr.write(`Usage: secureyeoman model default <get|set|clear>\n`);
      return 1;
  }
}

async function defaultGet(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  json: boolean
): Promise<number> {
  const result = await apiCall(baseUrl, '/api/v1/model/default', { token });
  if (!result.ok) {
    ctx.stderr.write(`Failed to get model default: ${apiErrorMessage(result)}\n`);
    return 1;
  }

  const data = result.data as { provider: string | null; model: string | null };

  if (json) {
    ctx.stdout.write(JSON.stringify(data, null, 2) + '\n');
    return 0;
  }

  if (data.provider && data.model) {
    ctx.stdout.write(`Provider: ${data.provider}\n`);
    ctx.stdout.write(`Model:    ${data.model}\n`);
  } else {
    ctx.stdout.write('No persistent model default set (using config file)\n');
  }
  return 0;
}

async function defaultSet(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  json: boolean,
  args: string[]
): Promise<number> {
  const [provider, model] = args;
  if (!provider || !model) {
    ctx.stderr.write('Usage: secureyeoman model default set <provider> <model>\n');
    return 1;
  }

  const result = await apiCall(baseUrl, '/api/v1/model/default', {
    method: 'POST',
    body: { provider, model },
    token,
  });

  if (!result.ok) {
    ctx.stderr.write(`Failed to set model default: ${apiErrorMessage(result)}\n`);
    return 1;
  }

  if (json) {
    ctx.stdout.write(JSON.stringify(result.data, null, 2) + '\n');
    return 0;
  }

  ctx.stdout.write(`Model default set to ${provider}/${model}\n`);
  return 0;
}

async function defaultClear(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  json: boolean
): Promise<number> {
  const result = await apiCall(baseUrl, '/api/v1/model/default', {
    method: 'DELETE',
    token,
  });

  if (!result.ok) {
    ctx.stderr.write(`Failed to clear model default: ${apiErrorMessage(result)}\n`);
    return 1;
  }

  ctx.stdout.write(json ? '{"success":true}\n' : 'Model default cleared\n');
  return 0;
}

// ── personality-fallbacks ──────────────────────────────────────────────

async function personalityFallbacks(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  json: boolean,
  personalityId: string | undefined,
  args: string[]
): Promise<number> {
  const sub = args[0];
  const subArgs = args.slice(1);

  switch (sub) {
    case 'get':
      return await pfGet(ctx, baseUrl, token, json, personalityId);
    case 'set':
      return await pfSet(ctx, baseUrl, token, json, personalityId, subArgs);
    case 'clear':
      return await pfClear(ctx, baseUrl, token, json, personalityId);
    default:
      ctx.stderr.write(
        'Usage: secureyeoman model personality-fallbacks <get|set|clear> [--personality-id ID]\n'
      );
      return 1;
  }
}

/** Resolve the target personality: the given one, otherwise the active personality. */
async function resolvePersonality(
  baseUrl: string,
  token: string | undefined,
  personalityId: string | undefined
): Promise<Personality> {
  if (personalityId) return findPersonality(baseUrl, token, personalityId);

  const result = await apiCall(baseUrl, '/api/v1/soul/personality', { token });
  if (!result.ok) throw new Error(`Failed to resolve personality: ${apiErrorMessage(result)}`);
  const { personality } = result.data as { personality: Personality | null };
  if (!personality) throw new Error('No personality is active; pass --personality-id');
  return personality;
}

async function pfGet(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  json: boolean,
  personalityId: string | undefined
): Promise<number> {
  const personality = await resolvePersonality(baseUrl, token, personalityId);
  const fallbacks = personality.modelFallbacks ?? [];

  if (json) {
    ctx.stdout.write(JSON.stringify(fallbacks, null, 2) + '\n');
    return 0;
  }

  if (fallbacks.length === 0) {
    ctx.stdout.write('No model fallbacks configured for this personality.\n');
  } else {
    ctx.stdout.write(`Model fallbacks for personality ${personality.id}:\n`);
    for (let i = 0; i < fallbacks.length; i++) {
      const fb = fallbacks[i]!;
      ctx.stdout.write(`  ${String(i + 1)}. ${fb.provider}/${fb.model}\n`);
    }
  }
  return 0;
}

async function pfSet(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  json: boolean,
  personalityId: string | undefined,
  args: string[]
): Promise<number> {
  if (args.length === 0) {
    ctx.stderr.write(
      'Usage: secureyeoman model personality-fallbacks set [--personality-id ID] <provider/model> [...]\n'
    );
    return 1;
  }

  if (args.length > 5) {
    ctx.stderr.write('Error: maximum 5 fallback models allowed\n');
    return 1;
  }

  const malformed = args.find((entry) => !/^[^/]+\/./.test(entry));
  if (malformed) {
    ctx.stderr.write(`Error: "${malformed}" is not <provider/model>\n`);
    return 1;
  }
  const modelFallbacks = args.map((entry) => {
    const [provider = '', ...rest] = entry.split('/');
    return { provider, model: rest.join('/') };
  });

  const personality = await resolvePersonality(baseUrl, token, personalityId);
  const result = await apiCall(baseUrl, `/api/v1/soul/personalities/${personality.id}`, {
    method: 'PUT',
    body: { modelFallbacks },
    token,
  });

  if (!result.ok) {
    ctx.stderr.write(`Failed to set model fallbacks: ${apiErrorMessage(result)}\n`);
    return 1;
  }

  if (json) {
    const updated = unwrap<Personality>(result.data, 'personality');
    ctx.stdout.write(JSON.stringify(updated.modelFallbacks ?? modelFallbacks, null, 2) + '\n');
    return 0;
  }

  ctx.stdout.write(`Model fallbacks updated for personality ${personality.id}:\n`);
  for (let i = 0; i < modelFallbacks.length; i++) {
    const fb = modelFallbacks[i]!;
    ctx.stdout.write(`  ${String(i + 1)}. ${fb.provider}/${fb.model}\n`);
  }
  return 0;
}

async function pfClear(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  json: boolean,
  personalityId: string | undefined
): Promise<number> {
  const personality = await resolvePersonality(baseUrl, token, personalityId);
  const result = await apiCall(baseUrl, `/api/v1/soul/personalities/${personality.id}`, {
    method: 'PUT',
    body: { modelFallbacks: [] },
    token,
  });

  if (!result.ok) {
    ctx.stderr.write(`Failed to clear model fallbacks: ${apiErrorMessage(result)}\n`);
    return 1;
  }

  if (json) {
    ctx.stdout.write(JSON.stringify({ modelFallbacks: [] }, null, 2) + '\n');
    return 0;
  }

  ctx.stdout.write(`Model fallbacks cleared for personality ${personality.id}.\n`);
  return 0;
}

// ── ollama pull ────────────────────────────────────────────────────────────

async function ollamaPull(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  json: boolean,
  args: string[]
): Promise<number> {
  const model = args[0];
  if (!model) {
    ctx.stderr.write('Usage: secureyeoman model pull <model>\n');
    return 1;
  }

  const progress = json ? ctx.stderr : ctx.stdout;
  progress.write(`Pulling ${model}...\n`);

  // No timeout: a large model takes as long as it takes.
  const response = await fetch(`${baseUrl}/api/v1/model/ollama/pull`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders(token) },
    body: JSON.stringify({ model }),
  }).catch((err: unknown) => {
    throw connectionError(baseUrl, err);
  });

  if (!response.ok) {
    const data: unknown = await response.json().catch(() => undefined);
    const reason = apiErrorMessage({ status: response.status, data });
    ctx.stderr.write(`Failed to pull ${model}: ${reason}\n`);
    return 1;
  }
  if (!response.body) {
    ctx.stderr.write('No response body\n');
    return 1;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let pulled = false;

  try {
    while (!pulled) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        const event = JSON.parse(line.slice('data: '.length)) as {
          status?: string;
          completed?: number;
          total?: number;
          error?: string;
        };
        if (event.error) {
          ctx.stderr.write(`Error: ${event.error}\n`);
          return 1;
        }
        // "success" is the last word of Ollama, to which the gateway adds "done".
        if (event.status === 'done' || event.status === 'success') {
          pulled = true;
        } else if (event.total && event.completed !== undefined) {
          const pct = Math.round((event.completed / event.total) * 100);
          const bar = '='.repeat(Math.floor(pct / 5)).padEnd(20);
          progress.write(`\r[${bar}] ${String(pct)}% ${event.status ?? ''}`);
        } else if (event.status) {
          progress.write(`  ${event.status}\n`);
        }
      }
    }
  } finally {
    reader.releaseLock();
  }

  if (!pulled) {
    ctx.stderr.write(`\nThe connection ended before ${model} was pulled\n`);
    return 1;
  }
  ctx.stdout.write(
    json ? JSON.stringify({ success: true, model }) + '\n' : `\n✓ ${model} pulled successfully\n`
  );
  return 0;
}

// ── ollama rm ─────────────────────────────────────────────────────────────

async function ollamaRm(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  json: boolean,
  args: string[]
): Promise<number> {
  const model = args[0];
  if (!model) {
    ctx.stderr.write('Usage: secureyeoman model rm <model>\n');
    return 1;
  }

  const encodedName = encodeURIComponent(model);
  const result = await apiCall(baseUrl, `/api/v1/model/ollama/${encodedName}`, {
    method: 'DELETE',
    token,
  });

  if (!result.ok) {
    ctx.stderr.write(`Failed to remove model: ${apiErrorMessage(result)}\n`);
    return 1;
  }

  ctx.stdout.write(json ? JSON.stringify({ success: true, model }) + '\n' : `✓ ${model} removed\n`);
  return 0;
}
