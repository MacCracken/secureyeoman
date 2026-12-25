/**
 * Default environment variable name for each provider's API key.
 * Ollama requires no key (local inference).
 */
export const PROVIDER_KEY_ENV: Record<string, string | null> = {
  anthropic: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
  gemini: 'GOOGLE_GENERATIVE_AI_API_KEY',
  opencode: 'OPENCODE_API_KEY',
  ollama: 'OLLAMA_HOST', // presence indicates Ollama is configured
  lmstudio: 'LMSTUDIO_BASE_URL', // presence indicates LM Studio is configured
  localai: 'LOCALAI_BASE_URL', // presence indicates LocalAI is configured
  deepseek: 'DEEPSEEK_API_KEY',
  mistral: 'MISTRAL_API_KEY',
  grok: 'XAI_API_KEY',
  letta: 'LETTA_API_KEY',
  groq: 'GROQ_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
  hoosh: 'HOOSH_API_KEY',
};

/** Providers that run on the operator's own machine and take no key. */
const LOCAL_PROVIDERS = new Set(['ollama', 'lmstudio', 'localai']);

/**
 * The variable that holds a provider's API key when the configuration names none.
 * Undefined for a provider without a key: it must not be given another provider's.
 */
export function defaultKeyEnv(provider: string): string | undefined {
  // The AGNOS gateway also works without a key, so it is offered whether or not one is set,
  // and is not in the table above.
  if (provider === 'agnos') return 'AGNOS_GATEWAY_API_KEY';
  if (LOCAL_PROVIDERS.has(provider)) return undefined;
  return PROVIDER_KEY_ENV[provider] ?? undefined;
}
