import { LlmError, type LlmProvider } from './provider.ts';

const DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
const TIMEOUT_MS = 3 * 60_000;

export interface GeminiOptions {
  apiKey: string;
  model: string;
  /** Overridable for tests. */
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

type JsonSchema = Record<string, unknown>;

/**
 * Converts the tracker's JSON schemas into the OpenAPI subset Gemini's
 * responseSchema accepts: single types (nullable unions become `nullable: true`),
 * no `additionalProperties`, no null inside enums.
 */
export function toGeminiSchema(schema: JsonSchema): JsonSchema {
  const out: JsonSchema = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'additionalProperties') continue;
    if (key === 'type' && Array.isArray(value)) {
      const types = value.filter((t) => t !== 'null');
      if (value.includes('null')) out.nullable = true;
      out.type = types[0] ?? 'string';
      continue;
    }
    if (key === 'enum' && Array.isArray(value)) {
      const values = value.filter((v) => v !== null);
      if (value.includes(null)) out.nullable = true;
      out.enum = values;
      continue;
    }
    if (key === 'properties' && value && typeof value === 'object') {
      out.properties = Object.fromEntries(
        Object.entries(value as Record<string, JsonSchema>).map(([k, v]) => [k, toGeminiSchema(v)]),
      );
      continue;
    }
    if (key === 'items' && value && typeof value === 'object') {
      out.items = toGeminiSchema(value as JsonSchema);
      continue;
    }
    out[key] = value;
  }
  return out;
}

interface GeminiResponse {
  candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] }; finishReason?: string }[];
  promptFeedback?: { blockReason?: string };
  error?: { code?: number; message?: string; status?: string };
}

export class GeminiProvider implements LlmProvider {
  readonly name = 'gemini';
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: GeminiOptions) {
    this.baseUrl = opts.baseUrl ?? DEFAULT_BASE_URL;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  /** Key validation is lazy: it proves itself at the first refresh. */
  async status(): Promise<{ found: boolean; path: string | null; loggedIn: boolean; detail: string }> {
    if (!this.opts.apiKey) return { found: false, path: null, loggedIn: false, detail: 'GEMINI_API_KEY is not set' };
    return { found: true, path: null, loggedIn: true, detail: `Gemini API key configured (${this.opts.model})` };
  }

  async runJson(prompt: string, schema: object, signal?: AbortSignal): Promise<unknown> {
    if (!this.opts.apiKey) {
      throw new LlmError('Gemini: GEMINI_API_KEY is not set. Create a free key at aistudio.google.com and add it to .env.', true);
    }
    const url = `${this.baseUrl}/models/${this.opts.model}:generateContent`;
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;

    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': this.opts.apiKey },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: {
            responseMimeType: 'application/json',
            responseSchema: toGeminiSchema(schema as JsonSchema),
            temperature: 0,
          },
        }),
        signal: combined,
      });
    } catch (err) {
      if ((err as Error).name === 'AbortError') throw new LlmError('Cancelled', true);
      if ((err as Error).name === 'TimeoutError') throw new LlmError('Gemini: request timed out');
      throw new LlmError(`Gemini: network error: ${(err as Error).message}`);
    }

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const msg = `Gemini API ${res.status}: ${text.slice(0, 200)}`;
      if (res.status === 429) throw new LlmError(`Gemini: quota or rate limit reached (free tier resets daily). ${msg}`, true);
      if (res.status === 400 || res.status === 401 || res.status === 403) throw new LlmError(msg, true);
      throw new LlmError(msg);
    }

    let data: GeminiResponse;
    try {
      data = (await res.json()) as GeminiResponse;
    } catch {
      throw new LlmError('Gemini returned a non-JSON envelope');
    }
    if (data.promptFeedback?.blockReason) {
      throw new LlmError(`Gemini blocked the prompt: ${data.promptFeedback.blockReason}`, true);
    }
    const parts = data.candidates?.[0]?.content?.parts ?? [];
    const text = parts
      .filter((p) => !p.thought)
      .map((p) => p.text ?? '')
      .join('');
    if (!text.trim()) throw new LlmError('Gemini returned no content');
    try {
      return JSON.parse(text);
    } catch {
      throw new LlmError('Gemini returned content that is not valid JSON');
    }
  }
}
