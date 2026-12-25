/**
 * How many tools one request may hold. A provider refuses a request with more, so
 * the whole chat would fail.
 */

import type { AIProviderName } from '@secureyeoman/shared';

/**
 * As the documentation of the providers has it (December 2026):
 * - OpenAI: 128, in the message of the 400 and in Azure's list of quotas.
 * - Groq: "a max of 128 functions are supported".
 * - Gemini: 128 function declarations in the reference of Google Cloud; that of the Gemini
 *   API gives no number.
 * - xAI: "up to a maximum of 1,000 tools".
 * - Anthropic: none; local servers have none either.
 */
const MAX_TOOLS: Partial<Record<AIProviderName, number>> = {
  grok: 1000,
  anthropic: Infinity,
  ollama: Infinity,
  lmstudio: Infinity,
  localai: Infinity,
};

/** The others publish none (Mistral, DeepSeek) or pass requests on to providers with this one. */
const DEFAULT_MAX_TOOLS = 128;

export function maxToolsOf(provider: AIProviderName): number {
  return MAX_TOOLS[provider] ?? DEFAULT_MAX_TOOLS;
}
