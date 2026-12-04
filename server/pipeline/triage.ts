import { LlmError, type LlmProvider } from '../llm/provider.ts';
import {
  extractPrompt,
  extractResponse,
  extractSchema,
  linkPrompt,
  linkResponse,
  linkSchema,
  screenPrompt,
  screenResponse,
  screenSchema,
  type LinkCandidate,
  type PromptRule,
} from '../llm/prompts.ts';
import type { EmailRow, ExtractResult } from '../types.ts';
import { cleanBody, sanitizeForPrompt } from './preprocess.ts';

export const SCREEN_BATCH = 100;
export const EXTRACT_BATCH = 15;

type Email = Pick<EmailRow, 'id' | 'from_name' | 'from_addr' | 'subject' | 'folder' | 'received_at' | 'preview' | 'body_text'>;

export interface BatchOutcome<R> {
  results: Map<number, R>;
  failed: Map<number, string>;
}

/**
 * Runs `call` over batches. A failing batch is retried once, then split in half until single emails fail on their own.
 * Fatal errors (usage limit, not logged in) stop everything and are rethrown.
 */
export async function runBatched<R>(
  emails: Email[],
  size: number,
  call: (batch: Email[]) => Promise<Map<number, R>>,
  onBatchDone?: (done: number) => void,
): Promise<BatchOutcome<R>> {
  const results = new Map<number, R>();
  const failed = new Map<number, string>();

  const attempt = async (batch: Email[]): Promise<void> => {
    let lastError = '';
    for (let tries = 0; tries < 2; tries++) {
      try {
        const map = await call(batch);
        for (const e of batch) {
          const r = map.get(e.id);
          if (r === undefined) failed.set(e.id, 'No result returned for this email');
          else results.set(e.id, r);
        }
        return;
      } catch (err) {
        if (err instanceof LlmError && err.fatal) throw err;
        lastError = (err as Error).message;
      }
    }
    if (batch.length === 1) {
      failed.set(batch[0].id, lastError);
      return;
    }
    const mid = Math.ceil(batch.length / 2);
    await attempt(batch.slice(0, mid));
    await attempt(batch.slice(mid));
  };

  for (let i = 0; i < emails.length; i += size) {
    const batch = emails.slice(i, i + size);
    await attempt(batch);
    onBatchDone?.(batch.length);
  }
  return { results, failed };
}

function sender(e: Email): string {
  return sanitizeForPrompt(e.from_name ? `${e.from_name} <${e.from_addr}>` : e.from_addr);
}

function parse<T>(schema: { safeParse: (v: unknown) => { success: true; data: T } | { success: false; error: { message: string } } }, raw: unknown): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new Error(`AI response failed validation: ${parsed.error.message.slice(0, 200)}`);
  return parsed.data;
}

export function screen(llm: LlmProvider, emails: Email[], onBatchDone?: (n: number) => void) {
  return runBatched<{ relevant: boolean; reason: string }>(
    emails,
    SCREEN_BATCH,
    async (batch) => {
      const prompt = screenPrompt(
        batch.map((e) => ({
          id: String(e.id),
          from: sender(e),
          subject: sanitizeForPrompt(e.subject),
          folder: e.folder,
          date: e.received_at.slice(0, 10),
          preview: sanitizeForPrompt(e.preview.replace(/\s+/g, ' ').slice(0, 300)),
        })),
      );
      const data = parse(screenResponse, await llm.runJson(prompt, screenSchema));
      return new Map(data.results.map((r) => [Number(r.id), { relevant: r.relevant, reason: r.reason }]));
    },
    onBatchDone,
  );
}

export interface LinkRequest {
  email: EmailRow;
  extraction: ExtractResult;
  candidates: LinkCandidate[];
}

export const LINK_BATCH = 10;

export function link(llm: LlmProvider, requests: LinkRequest[], rules: PromptRule[] = []) {
  const byId = new Map(requests.map((r) => [r.email.id, r]));
  return runBatched<{ applicationId: number | null; confidence: number; reason: string }>(
    requests.map((r) => r.email),
    LINK_BATCH,
    async (batch) => {
      const prompt = linkPrompt(
        batch.map((e) => {
          const r = byId.get(e.id)!;
          return {
            id: String(e.id),
            from: sender(e),
            subject: sanitizeForPrompt(e.subject),
            folder: e.folder,
            date: e.received_at.slice(0, 10),
            company: r.extraction.company,
            agency: r.extraction.agency ?? null,
            role: r.extraction.role,
            status: r.extraction.status ?? 'unknown',
            summary: sanitizeForPrompt(r.extraction.summary),
            candidates: r.candidates,
          };
        }),
        rules,
      );
      const data = parse(linkResponse, await llm.runJson(prompt, linkSchema));
      return new Map(data.results.map((r) => [Number(r.id), { applicationId: r.applicationId, confidence: r.confidence, reason: r.reason }]));
    },
  );
}

export function extract(
  llm: LlmProvider,
  emails: Email[],
  hint?: string,
  onBatchDone?: (n: number) => void,
  rules: PromptRule[] = [],
) {
  return runBatched<ExtractResult>(
    emails,
    EXTRACT_BATCH,
    async (batch) => {
      const prompt = extractPrompt(
        batch.map((e) => ({
          id: String(e.id),
          from: sender(e),
          subject: sanitizeForPrompt(e.subject),
          folder: e.folder,
          date: e.received_at.slice(0, 10),
          body: sanitizeForPrompt(cleanBody(e.body_text || e.preview)),
        })),
        hint,
        rules,
      );
      const data = parse(extractResponse, await llm.runJson(prompt, extractSchema));
      return new Map(data.results.map((r) => [Number(r.id), r]));
    },
    onBatchDone,
  );
}
