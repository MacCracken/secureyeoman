/**
 * Cost Calculator
 *
 * Pricing lookup and cost calculation for AI model usage.
 * Prices are per 1M tokens (input / output) in USD.
 * Ollama models are always $0 (local inference).
 */

import type { TokenUsage, AIProviderName } from '@secureyeoman/shared';
import { GeminiProvider } from './providers/gemini.js';
import { AnthropicProvider } from './providers/anthropic.js';
import { OpenAIProvider } from './providers/openai.js';
import { OllamaProvider } from './providers/ollama.js';
import { OpenCodeProvider } from './providers/opencode.js';
import { LMStudioProvider } from './providers/lmstudio.js';
import { LocalAIProvider } from './providers/localai.js';
import { DeepSeekProvider } from './providers/deepseek.js';
import { GrokProvider } from './providers/grok.js';
import { MistralProvider } from './providers/mistral.js';
import { LettaProvider } from './providers/letta.js';
import { GroqProvider } from './providers/groq.js';
import { OpenRouterProvider } from './providers/openrouter.js';

interface TokenPrices {
  inputPer1M: number;
  outputPer1M: number;
  cachedInputPer1M?: number;
}

interface ModelPricing extends TokenPrices {
  /** Prices of the whole request once its prompt is longer than `above` tokens. */
  longPrompt?: TokenPrices & { above: number };
}

// Static pricing table — update as providers change pricing.
// Only models in the model registry are offered for selection. The others here are
// priced because the Anthropic API still lists them, or because past usage needs it.
const PRICING: Record<string, ModelPricing> = {
  // Anthropic Claude
  'claude-opus-5-6': { inputPer1M: 4, outputPer1M: 20, cachedInputPer1M: 0.2 },
  'claude-sonnet-5-6': { inputPer1M: 2, outputPer1M: 10, cachedInputPer1M: 0.1 },
  'claude-haiku-5-5': {
    inputPer1M: 0.1,
    outputPer1M: 0.5,
    cachedInputPer1M: 0.01,
    longPrompt: { above: 100_000, inputPer1M: 0.5, outputPer1M: 2.5, cachedInputPer1M: 0.05 },
  },
  'claude-opus-4-6': { inputPer1M: 5, outputPer1M: 25, cachedInputPer1M: 0.5 },
  'claude-sonnet-4-6': { inputPer1M: 3, outputPer1M: 15, cachedInputPer1M: 0.3 },
  'claude-haiku-4-5': { inputPer1M: 1, outputPer1M: 5, cachedInputPer1M: 0.1 },

  // Anthropic Claude — still served, not in the registry
  'claude-fable-5-2': { inputPer1M: 8, outputPer1M: 40, cachedInputPer1M: 0.2 },
  'claude-fable-5-1': { inputPer1M: 10, outputPer1M: 50, cachedInputPer1M: 0.25 },
  'claude-fable-5': { inputPer1M: 10, outputPer1M: 50, cachedInputPer1M: 1 },
  'claude-opus-5-5': { inputPer1M: 4, outputPer1M: 20, cachedInputPer1M: 0.2 },
  'claude-opus-5': { inputPer1M: 5, outputPer1M: 25, cachedInputPer1M: 0.5 },
  'claude-opus-4-8': { inputPer1M: 5, outputPer1M: 25, cachedInputPer1M: 0.5 },
  'claude-opus-4-7': { inputPer1M: 5, outputPer1M: 25, cachedInputPer1M: 0.5 },
  'claude-opus-4-5': { inputPer1M: 5, outputPer1M: 25, cachedInputPer1M: 0.5 },
  'claude-sonnet-5-5': { inputPer1M: 2, outputPer1M: 10, cachedInputPer1M: 0.1 },
  'claude-sonnet-5': { inputPer1M: 2, outputPer1M: 10, cachedInputPer1M: 0.2 },

  // Anthropic Claude — retired, or never a valid id; kept to price past usage
  'claude-opus-4-1': { inputPer1M: 15, outputPer1M: 75, cachedInputPer1M: 1.5 },
  'claude-opus-4-0': { inputPer1M: 15, outputPer1M: 75, cachedInputPer1M: 1.5 },
  'claude-opus-4-20250514': { inputPer1M: 15, outputPer1M: 75, cachedInputPer1M: 1.5 },
  'claude-sonnet-4-20250514': { inputPer1M: 3, outputPer1M: 15, cachedInputPer1M: 0.3 },
  'claude-sonnet-4-5': { inputPer1M: 3, outputPer1M: 15, cachedInputPer1M: 0.3 },
  'claude-haiku-3-5-20241022': { inputPer1M: 0.8, outputPer1M: 4, cachedInputPer1M: 0.08 },

  // OpenAI
  'gpt-4o': { inputPer1M: 2.5, outputPer1M: 10 },
  'gpt-4o-mini': { inputPer1M: 0.15, outputPer1M: 0.6 },
  'gpt-4-turbo': { inputPer1M: 10, outputPer1M: 30 },
  o1: { inputPer1M: 15, outputPer1M: 60 },
  'o1-mini': { inputPer1M: 3, outputPer1M: 12 },
  'o3-mini': { inputPer1M: 1.1, outputPer1M: 4.4 },
  o3: { inputPer1M: 10, outputPer1M: 40 },

  // Google Gemini (static fallback — dynamic models fetched via getAvailableModelsAsync)
  'gemini-2.0-flash': { inputPer1M: 0.1, outputPer1M: 0.4 },
  'gemini-2.0-flash-lite': { inputPer1M: 0.075, outputPer1M: 0.3 },

  // OpenCode Zen
  'gpt-5.2': { inputPer1M: 1.75, outputPer1M: 14 },
  'gemini-3-flash': { inputPer1M: 0.5, outputPer1M: 3 },
  'qwen3-coder': { inputPer1M: 0.45, outputPer1M: 1.5 },
  'big-pickle': { inputPer1M: 0, outputPer1M: 0 },

  // DeepSeek
  'deepseek-chat': { inputPer1M: 0.27, outputPer1M: 1.1 },
  'deepseek-coder': { inputPer1M: 0.14, outputPer1M: 0.28 },
  'deepseek-reasoner': { inputPer1M: 0.55, outputPer1M: 2.19 },

  // x.ai Grok
  'grok-3': { inputPer1M: 3, outputPer1M: 15 },
  'grok-3-mini': { inputPer1M: 0.3, outputPer1M: 0.5 },
  'grok-2-1212': { inputPer1M: 2, outputPer1M: 10 },
  'grok-2-vision-1212': { inputPer1M: 2, outputPer1M: 10 },

  // Letta (stateful agent platform — model IDs use provider/model-id format)
  'openai/gpt-4o': { inputPer1M: 2.5, outputPer1M: 10 },
  'openai/gpt-4o-mini': { inputPer1M: 0.15, outputPer1M: 0.6 },
  'anthropic/claude-sonnet-4-6': { inputPer1M: 3, outputPer1M: 15 },
  'anthropic/claude-haiku-4-5-20251001': { inputPer1M: 1, outputPer1M: 5 },
  // Retired or never valid; kept to price past usage
  'anthropic/claude-sonnet-4-20250514': { inputPer1M: 3, outputPer1M: 15 },
  'anthropic/claude-haiku-3-5-20241022': { inputPer1M: 0.8, outputPer1M: 4 },

  // Groq (hosted inference)
  'llama-3.3-70b-versatile': { inputPer1M: 0.59, outputPer1M: 0.79 },
  'llama-3.1-8b-instant': { inputPer1M: 0.05, outputPer1M: 0.08 },
  'mixtral-8x7b-32768': { inputPer1M: 0.24, outputPer1M: 0.24 },
  'gemma2-9b-it': { inputPer1M: 0.2, outputPer1M: 0.2 },
};

/** Listed price of a model, also for the dated form of its id ("claude-haiku-4-5-20251001"). */
function listedPrice(model: string): ModelPricing | undefined {
  return PRICING[model] ?? PRICING[model.replace(/-\d{8}$/, '')];
}

// Fallback pricing per provider when model is unknown
const FALLBACK_PRICING: Record<string, ModelPricing> = {
  anthropic: { inputPer1M: 3, outputPer1M: 15 },
  openai: { inputPer1M: 2.5, outputPer1M: 10 },
  gemini: { inputPer1M: 1.25, outputPer1M: 5 },
  ollama: { inputPer1M: 0, outputPer1M: 0 },
  opencode: { inputPer1M: 1, outputPer1M: 5 },
  lmstudio: { inputPer1M: 0, outputPer1M: 0 },
  localai: { inputPer1M: 0, outputPer1M: 0 },
  deepseek: { inputPer1M: 0.27, outputPer1M: 1.1 },
  mistral: { inputPer1M: 2, outputPer1M: 6 },
  grok: { inputPer1M: 2, outputPer1M: 10 },
  letta: { inputPer1M: 2.5, outputPer1M: 10 },
  groq: { inputPer1M: 0.3, outputPer1M: 0.5 },
  openrouter: { inputPer1M: 2, outputPer1M: 8 },
};

export interface AvailableModel {
  provider: string;
  model: string;
  inputPer1M: number;
  outputPer1M: number;
  cachedInputPer1M?: number;
}

import { resolveProvider } from './model-registry.js';
import { PROVIDER_KEY_ENV } from './provider-keys.js';

// MODEL_PROVIDER_MAP is now derived from the centralized model-registry.
// Use resolveProvider() for model→provider lookups.

export { PROVIDER_KEY_ENV };

/**
 * Returns all known models grouped by provider.
 * When `onlyAvailable` is true, providers whose API key env var is not set
 * are excluded (Ollama is always included since it needs no key).
 */
export function getAvailableModels(onlyAvailable = false): Record<string, AvailableModel[]> {
  const grouped: Record<string, AvailableModel[]> = {};

  for (const [model, pricing] of Object.entries(PRICING)) {
    const provider = resolveProvider(model);
    if (!provider) continue; // priced, but not offered (see PRICING)
    if (!grouped[provider]) {
      grouped[provider] = [];
    }
    grouped[provider].push({
      provider,
      model,
      inputPer1M: pricing.inputPer1M,
      outputPer1M: pricing.outputPer1M,
      cachedInputPer1M: pricing.cachedInputPer1M,
    });
  }

  // Add local provider placeholders if not already populated from pricing table
  for (const localProvider of ['ollama', 'lmstudio', 'localai']) {
    if (!grouped[localProvider]) {
      grouped[localProvider] = [
        {
          provider: localProvider,
          model: 'local',
          inputPer1M: 0,
          outputPer1M: 0,
        },
      ];
    }
  }

  if (onlyAvailable) {
    for (const provider of Object.keys(grouped)) {
      const keyEnv = PROVIDER_KEY_ENV[provider];
      // If the provider's env var is not set, remove it
      if (keyEnv && !process.env[keyEnv]) {
        delete grouped[provider];
      }
    }
  }

  return grouped;
}

// ── Dynamic model discovery (cached) ─────────────────────────────────

let _dynamicCache: { result: Record<string, AvailableModel[]>; ts: number } | null = null;
let _fetchInFlight: Promise<Record<string, AvailableModel[]>> | null = null;
const CACHE_TTL_MS = 60 * 1000; // 60 seconds — faster refresh for local model discovery

/**
 * Returns models grouped by provider, dynamically fetching models
 * from all provider APIs when their respective API keys are set.
 * Results are cached for 10 minutes to avoid repeated API calls.
 */
export async function getAvailableModelsAsync(
  onlyAvailable = false
): Promise<Record<string, AvailableModel[]>> {
  const now = Date.now();

  if (_dynamicCache && now - _dynamicCache.ts < CACHE_TTL_MS) {
    return filterByAvailability(_dynamicCache.result, onlyAvailable);
  }

  // Deduplicate concurrent fetches — only one in-flight request at a time
  if (_fetchInFlight) {
    const result = await _fetchInFlight;
    return filterByAvailability(result, onlyAvailable);
  }

  _fetchInFlight = (async () => {
    try {
      return await _fetchAvailableModels();
    } finally {
      _fetchInFlight = null;
    }
  })();

  const result = await _fetchInFlight;
  return filterByAvailability(result, onlyAvailable);
}

async function _fetchAvailableModels(): Promise<Record<string, AvailableModel[]>> {
  const now = Date.now();
  // Start with the static table
  const grouped = getAvailableModels(false);

  // Build dynamic fetch tasks for each provider with credentials set
  const anthropicKey = process.env.ANTHROPIC_API_KEY;
  const openaiKey = process.env.OPENAI_API_KEY;
  const geminiKey = process.env.GOOGLE_GENERATIVE_AI_API_KEY;
  const opencodeKey = process.env.OPENCODE_API_KEY;
  const ollamaHost = process.env.OLLAMA_HOST;

  const tasks: { provider: string; promise: Promise<AvailableModel[]> }[] = [];

  if (anthropicKey) {
    tasks.push({
      provider: 'anthropic',
      promise: AnthropicProvider.fetchAvailableModels(anthropicKey).then((models) =>
        models.map((m) => {
          const knownPricing = listedPrice(m.id);
          const fallback = FALLBACK_PRICING.anthropic!;
          return {
            provider: 'anthropic',
            model: m.id,
            inputPer1M: knownPricing?.inputPer1M ?? fallback.inputPer1M,
            outputPer1M: knownPricing?.outputPer1M ?? fallback.outputPer1M,
            cachedInputPer1M: knownPricing?.cachedInputPer1M,
          };
        })
      ),
    });
  }

  if (openaiKey) {
    tasks.push({
      provider: 'openai',
      promise: OpenAIProvider.fetchAvailableModels(openaiKey).then((models) =>
        models.map((m) => {
          const knownPricing = PRICING[m.id];
          const fallback = FALLBACK_PRICING.openai!;
          return {
            provider: 'openai',
            model: m.id,
            inputPer1M: knownPricing?.inputPer1M ?? fallback.inputPer1M,
            outputPer1M: knownPricing?.outputPer1M ?? fallback.outputPer1M,
            cachedInputPer1M: knownPricing?.cachedInputPer1M,
          };
        })
      ),
    });
  }

  if (geminiKey) {
    tasks.push({
      provider: 'gemini',
      promise: GeminiProvider.fetchAvailableModels(geminiKey).then((models) =>
        models.map((m) => {
          const knownPricing = PRICING[m.id];
          const fallback = FALLBACK_PRICING.gemini!;
          return {
            provider: 'gemini',
            model: m.id,
            inputPer1M: knownPricing?.inputPer1M ?? fallback.inputPer1M,
            outputPer1M: knownPricing?.outputPer1M ?? fallback.outputPer1M,
            cachedInputPer1M: knownPricing?.cachedInputPer1M,
          };
        })
      ),
    });
  }

  if (opencodeKey) {
    tasks.push({
      provider: 'opencode',
      promise: OpenCodeProvider.fetchAvailableModels(opencodeKey).then((models) =>
        models.map((m) => {
          const knownPricing = PRICING[m.id];
          const fallback = FALLBACK_PRICING.opencode!;
          return {
            provider: 'opencode',
            model: m.id,
            inputPer1M: knownPricing?.inputPer1M ?? fallback.inputPer1M,
            outputPer1M: knownPricing?.outputPer1M ?? fallback.outputPer1M,
            cachedInputPer1M: knownPricing?.cachedInputPer1M,
          };
        })
      ),
    });
  }

  if (ollamaHost) {
    tasks.push({
      provider: 'ollama',
      promise: OllamaProvider.fetchAvailableModels(ollamaHost).then((models) =>
        models.map((m) => ({
          provider: 'ollama',
          model: m.id,
          inputPer1M: 0,
          outputPer1M: 0,
        }))
      ),
    });
  }

  const lmstudioBase = process.env.LMSTUDIO_BASE_URL;
  if (lmstudioBase) {
    tasks.push({
      provider: 'lmstudio',
      promise: LMStudioProvider.fetchAvailableModels(lmstudioBase).then((models) =>
        models.map((m) => ({
          provider: 'lmstudio',
          model: m.id,
          inputPer1M: 0,
          outputPer1M: 0,
        }))
      ),
    });
  }

  const deepseekKey = process.env.DEEPSEEK_API_KEY;
  if (deepseekKey) {
    tasks.push({
      provider: 'deepseek',
      promise: DeepSeekProvider.fetchAvailableModels(deepseekKey).then((models) => {
        const list = models.length > 0 ? models : DeepSeekProvider.getKnownModels();
        return list.map((m) => {
          const knownPricing = PRICING[m.id];
          const fallback = FALLBACK_PRICING.deepseek!;
          return {
            provider: 'deepseek',
            model: m.id,
            inputPer1M: knownPricing?.inputPer1M ?? fallback.inputPer1M,
            outputPer1M: knownPricing?.outputPer1M ?? fallback.outputPer1M,
            cachedInputPer1M: knownPricing?.cachedInputPer1M,
          };
        });
      }),
    });
  }

  const localaiBase = process.env.LOCALAI_BASE_URL;
  if (localaiBase) {
    tasks.push({
      provider: 'localai',
      promise: LocalAIProvider.fetchAvailableModels(localaiBase).then((models) =>
        models.map((m) => ({
          provider: 'localai',
          model: m.id,
          inputPer1M: 0,
          outputPer1M: 0,
        }))
      ),
    });
  }

  const mistralKey = process.env.MISTRAL_API_KEY;
  if (mistralKey) {
    tasks.push({
      provider: 'mistral',
      promise: MistralProvider.fetchAvailableModels(mistralKey).then((models) => {
        const list = models.length > 0 ? models : MistralProvider.getKnownModels();
        return list.map((m) => {
          const knownPricing = PRICING[m.id];
          const fallback = FALLBACK_PRICING.mistral!;
          return {
            provider: 'mistral',
            model: m.id,
            inputPer1M: knownPricing?.inputPer1M ?? fallback.inputPer1M,
            outputPer1M: knownPricing?.outputPer1M ?? fallback.outputPer1M,
            cachedInputPer1M: knownPricing?.cachedInputPer1M,
          };
        });
      }),
    });
  }

  const xaiKey = process.env.XAI_API_KEY;
  if (xaiKey) {
    tasks.push({
      provider: 'grok',
      promise: GrokProvider.fetchAvailableModels(xaiKey).then((models) => {
        const list = models.length > 0 ? models : GrokProvider.getKnownModels();
        return list.map((m) => {
          const knownPricing = PRICING[m.id];
          const fallback = FALLBACK_PRICING.grok!;
          return {
            provider: 'grok',
            model: m.id,
            inputPer1M: knownPricing?.inputPer1M ?? fallback.inputPer1M,
            outputPer1M: knownPricing?.outputPer1M ?? fallback.outputPer1M,
            cachedInputPer1M: knownPricing?.cachedInputPer1M,
          };
        });
      }),
    });
  }

  const lettaKey = process.env.LETTA_API_KEY;
  if (lettaKey) {
    tasks.push({
      provider: 'letta',
      promise: LettaProvider.fetchAvailableModels(lettaKey).then((models) => {
        const list = models.length > 0 ? models : LettaProvider.getKnownModels();
        return list.map((m) => {
          const knownPricing = PRICING[m.id];
          const fallback = FALLBACK_PRICING.letta!;
          return {
            provider: 'letta',
            model: m.id,
            inputPer1M: knownPricing?.inputPer1M ?? fallback.inputPer1M,
            outputPer1M: knownPricing?.outputPer1M ?? fallback.outputPer1M,
            cachedInputPer1M: knownPricing?.cachedInputPer1M,
          };
        });
      }),
    });
  }

  const groqKey = process.env.GROQ_API_KEY;
  if (groqKey) {
    tasks.push({
      provider: 'groq',
      promise: GroqProvider.fetchAvailableModels(groqKey).then((models) => {
        const list = models.length > 0 ? models : GroqProvider.getKnownModels();
        return list.map((m) => {
          const knownPricing = PRICING[m.id];
          const fallback = FALLBACK_PRICING.groq!;
          return {
            provider: 'groq',
            model: m.id,
            inputPer1M: knownPricing?.inputPer1M ?? fallback.inputPer1M,
            outputPer1M: knownPricing?.outputPer1M ?? fallback.outputPer1M,
            cachedInputPer1M: knownPricing?.cachedInputPer1M,
          };
        });
      }),
    });
  }

  const openrouterKey = process.env.OPENROUTER_API_KEY;
  if (openrouterKey) {
    tasks.push({
      provider: 'openrouter',
      promise: OpenRouterProvider.fetchAvailableModels(openrouterKey).then((models) => {
        const list = models.length > 0 ? models : OpenRouterProvider.getKnownModels();
        return list.map((m) => {
          const knownPricing = PRICING[m.id];
          const fallback = FALLBACK_PRICING.openrouter!;
          return {
            provider: 'openrouter',
            model: m.id,
            inputPer1M: knownPricing?.inputPer1M ?? fallback.inputPer1M,
            outputPer1M: knownPricing?.outputPer1M ?? fallback.outputPer1M,
            cachedInputPer1M: knownPricing?.cachedInputPer1M,
          };
        });
      }),
    });
  }

  // Fetch all in parallel
  const results = await Promise.allSettled(tasks.map((t) => t.promise));

  for (let i = 0; i < tasks.length; i++) {
    const result = results[i]!;
    const { provider } = tasks[i]!;
    if (result.status === 'fulfilled' && result.value.length > 0) {
      grouped[provider] = result.value;
    }
    // On failure or empty result, keep the static models
  }

  _dynamicCache = { result: grouped, ts: now };
  return grouped;
}

function filterByAvailability(
  grouped: Record<string, AvailableModel[]>,
  onlyAvailable: boolean
): Record<string, AvailableModel[]> {
  if (!onlyAvailable) return grouped;

  const filtered: Record<string, AvailableModel[]> = {};
  for (const [provider, models] of Object.entries(grouped)) {
    const keyEnv = PROVIDER_KEY_ENV[provider];
    if (keyEnv && !process.env[keyEnv]) continue;
    filtered[provider] = models;
  }
  return filtered;
}

/** @internal — exposed for testing */
export function _clearDynamicCache(): void {
  _dynamicCache = null;
}

export class CostCalculator {
  /**
   * Calculate cost in USD for a given provider, model, and token usage.
   */
  calculate(provider: AIProviderName, model: string, usage: TokenUsage): number {
    if (provider === 'ollama' || provider === 'lmstudio' || provider === 'localai') {
      return 0;
    }

    const listed = this.getPricing(provider, model);
    const pricing =
      listed.longPrompt && usage.inputTokens > listed.longPrompt.above ? listed.longPrompt : listed;

    const nonCachedInput = Math.max(0, usage.inputTokens - usage.cachedTokens);
    const inputCost = (nonCachedInput / 1_000_000) * pricing.inputPer1M;
    // Without a listed price for cached input, count it in full rather than as free.
    const cachedCost =
      (usage.cachedTokens / 1_000_000) * (pricing.cachedInputPer1M ?? pricing.inputPer1M);
    // Part of the input tokens; Anthropic charges a quarter more for them.
    const cacheWriteSurcharge =
      ((usage.cacheWriteTokens ?? 0) / 1_000_000) * pricing.inputPer1M * 0.25;
    const outputCost = (usage.outputTokens / 1_000_000) * pricing.outputPer1M;

    return inputCost + cachedCost + cacheWriteSurcharge + outputCost;
  }

  /**
   * Look up pricing for a model, falling back to provider defaults.
   */
  getPricing(provider: AIProviderName, model: string): ModelPricing {
    const exact = listedPrice(model);
    if (exact) {
      return exact;
    }

    // Another form of a listed id. The longest one counts, or "gpt-4o-2024-11-20"
    // would have the price of gpt-4o-mini.
    const base = Object.keys(PRICING)
      .filter((key) => model.startsWith(`${key}-`))
      .sort((a, b) => b.length - a.length)[0];
    if (base) return PRICING[base]!;

    // Another version of the family ("claude-sonnet-4-7" has the price of a claude-sonnet-4-*)
    for (const [key, pricing] of Object.entries(PRICING)) {
      if (model.startsWith(key.split('-').slice(0, -1).join('-')) && key.split('-').length > 2) {
        return pricing;
      }
    }

    // Provider fallback
    return FALLBACK_PRICING[provider] ?? { inputPer1M: 0, outputPer1M: 0 };
  }
}
