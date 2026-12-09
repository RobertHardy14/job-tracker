import { describe, expect, it } from 'vitest';
import { GeminiProvider, toGeminiSchema } from '../server/llm/gemini.ts';
import { resolveProviderChoice } from '../server/llm/select.ts';
import { extractSchema, linkSchema, screenSchema } from '../server/llm/prompts.ts';
import { LlmError } from '../server/llm/provider.ts';

describe('toGeminiSchema', () => {
  it('converts nullable string unions to nullable: true', () => {
    const out = toGeminiSchema({ type: ['string', 'null'] });
    expect(out).toEqual({ type: 'string', nullable: true });
  });

  it('drops null from enums and marks nullable', () => {
    const out = toGeminiSchema({ type: ['string', 'null'], enum: ['a', 'b', null] });
    expect(out).toEqual({ type: 'string', enum: ['a', 'b'], nullable: true });
  });

  it('strips additionalProperties recursively', () => {
    const out = toGeminiSchema({
      type: 'object',
      additionalProperties: false,
      properties: { nested: { type: 'object', additionalProperties: false, properties: {} } },
    }) as any;
    expect(out.additionalProperties).toBeUndefined();
    expect(out.properties.nested.additionalProperties).toBeUndefined();
  });

  it('converts the real pipeline schemas without type arrays or null enums', () => {
    for (const schema of [screenSchema, extractSchema, linkSchema]) {
      const json = JSON.stringify(toGeminiSchema(schema as any));
      expect(json).not.toContain('"type":["');
      expect(json).not.toContain('null]');
      expect(json).not.toContain('additionalProperties');
    }
  });

  it('keeps scalar types intact', () => {
    expect(toGeminiSchema({ type: 'integer' })).toEqual({ type: 'integer' });
    expect(toGeminiSchema({ type: 'number' })).toEqual({ type: 'number' });
    expect(toGeminiSchema({ type: 'boolean' })).toEqual({ type: 'boolean' });
  });
});

describe('resolveProviderChoice', () => {
  it('prefers gemini when a key is configured', () => {
    expect(resolveProviderChoice({ geminiApiKey: 'x' })).toBe('gemini');
  });
  it('falls back to codex without a key', () => {
    expect(resolveProviderChoice({})).toBe('codex');
    expect(resolveProviderChoice({ geminiApiKey: '' })).toBe('codex');
  });
  it('explicit LLM_PROVIDER wins either way', () => {
    expect(resolveProviderChoice({ llmProvider: 'codex', geminiApiKey: 'x' })).toBe('codex');
    expect(resolveProviderChoice({ llmProvider: 'gemini' })).toBe('gemini');
    expect(resolveProviderChoice({ llmProvider: 'GEMINI', geminiApiKey: 'x' })).toBe('gemini');
  });
});

function fakeFetch(status: number, body: unknown): typeof fetch {
  return (async () =>
    ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
      text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    }) as Response) as typeof fetch;
}

const okEnvelope = (payload: unknown) => ({
  candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] }, finishReason: 'STOP' }],
});

describe('GeminiProvider.runJson', () => {
  const schema = { type: 'object', properties: { a: { type: 'string' } } };

  it('returns parsed JSON from the candidate text', async () => {
    const p = new GeminiProvider({ apiKey: 'k', model: 'm', fetchImpl: fakeFetch(200, okEnvelope({ a: 'hi' })) });
    expect(await p.runJson('prompt', schema)).toEqual({ a: 'hi' });
  });

  it('sends schema converted and key header', async () => {
    let seen: any = null;
    const fetchImpl = (async (url: any, init: any) => {
      seen = { url, init };
      return { ok: true, status: 200, json: async () => okEnvelope({}), text: async () => '' } as Response;
    }) as typeof fetch;
    const p = new GeminiProvider({ apiKey: 'secret-key', model: 'gemini-x', fetchImpl });
    await p.runJson('prompt', { type: 'object', additionalProperties: false, properties: { s: { type: ['string', 'null'] } } } as any);
    expect(seen.url).toContain('/models/gemini-x:generateContent');
    expect(seen.init.headers['x-goog-api-key']).toBe('secret-key');
    const body = JSON.parse(seen.init.body);
    expect(body.generationConfig.responseMimeType).toBe('application/json');
    expect(body.generationConfig.responseSchema.additionalProperties).toBeUndefined();
    expect(body.generationConfig.responseSchema.properties.s).toEqual({ type: 'string', nullable: true });
  });

  it('missing key is fatal', async () => {
    const p = new GeminiProvider({ apiKey: '', model: 'm' });
    const err = await p.runJson('p', schema).catch((e) => e);
    expect(err).toBeInstanceOf(LlmError);
    expect((err as LlmError).fatal).toBe(true);
  });

  it('429 is fatal (quota exhausted for the day)', async () => {
    const p = new GeminiProvider({ apiKey: 'k', model: 'm', fetchImpl: fakeFetch(429, 'quota exceeded') });
    const err = await p.runJson('p', schema).catch((e) => e);
    expect((err as LlmError).fatal).toBe(true);
  });

  it('401/403 are fatal, 500 is retriable', async () => {
    for (const [status, fatal] of [[401, true], [403, true], [500, false]] as const) {
      const p = new GeminiProvider({ apiKey: 'k', model: 'm', fetchImpl: fakeFetch(status, 'err') });
      const err = await p.runJson('p', schema).catch((e) => e);
      expect((err as LlmError).fatal).toBe(fatal);
    }
  });

  it('invalid JSON content is a non-fatal error', async () => {
    const p = new GeminiProvider({
      apiKey: 'k',
      model: 'm',
      fetchImpl: fakeFetch(200, { candidates: [{ content: { parts: [{ text: 'not json' }] } }] }),
    });
    const err = await p.runJson('p', schema).catch((e) => e);
    expect(err).toBeInstanceOf(LlmError);
    expect((err as LlmError).fatal).toBe(false);
  });
});
