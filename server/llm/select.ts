/**
 * Picks the LLM provider: explicit LLM_PROVIDER wins; otherwise Gemini when a
 * key is configured, falling back to Codex.
 */
export function resolveProviderChoice(env: { llmProvider?: string; geminiApiKey?: string }): 'gemini' | 'codex' {
  const explicit = env.llmProvider?.trim().toLowerCase();
  if (explicit === 'gemini' || explicit === 'codex') return explicit;
  return env.geminiApiKey?.trim() ? 'gemini' : 'codex';
}
