import { describe, expect, it } from 'vitest';
import { LlmError } from '../server/llm/provider.ts';
import { MockProvider } from '../server/llm/mock.ts';
import { extract, runBatched } from '../server/pipeline/triage.ts';
import { idsIn, memRepo, msg } from './helpers.ts';

const emails = (n: number) => {
  const repo = memRepo();
  return Array.from({ length: n }, () => repo.upsertEmail(msg()).row);
};

describe('runBatched', () => {
  it('retries once, then splits failing batches down to single emails', async () => {
    const list = emails(4);
    const bad = list[2].id;
    const calls: number[][] = [];
    const out = await runBatched(list, 4, async (batch) => {
      calls.push(batch.map((e) => e.id));
      if (batch.some((e) => e.id === bad)) throw new Error('invalid json');
      return new Map(batch.map((e) => [e.id, 'ok']));
    });
    expect([...out.results.keys()].sort()).toEqual(list.filter((e) => e.id !== bad).map((e) => e.id).sort());
    expect(out.failed.get(bad)).toBe('invalid json');
    expect(calls[0]).toHaveLength(4);
    expect(calls[1]).toHaveLength(4); // retry before splitting
  });

  it('rethrows fatal errors immediately', async () => {
    await expect(
      runBatched(emails(3), 2, async () => {
        throw new LlmError('usage limit reached', true);
      }),
    ).rejects.toThrow('usage limit');
  });

  it('marks emails missing from the response as failed', async () => {
    const list = emails(2);
    const out = await runBatched(list, 5, async () => new Map([[list[0].id, 'ok']]));
    expect(out.failed.has(list[1].id)).toBe(true);
  });
});

describe('extract', () => {
  it('validates AI output and passes the user hint', async () => {
    const list = emails(2);
    const llm = new MockProvider((prompt) => ({
      results: idsIn(prompt).map((id) => ({
        id,
        category: 'application_update',
        company: 'Acme',
        role: null,
        location: null,
        status: 'rejected',
        confidence: 0.9,
        summary: 'Rejected',
      })),
    }));
    const out = await extract(llm, list, 'USER HINT');
    expect(out.results.size).toBe(2);
    expect(llm.calls[0].prompt).toContain('USER HINT');
  });

  it('treats schema-invalid output as a failure', async () => {
    const list = emails(1);
    const llm = new MockProvider(() => ({ results: [{ id: String(list[0].id), category: 'nope' }] }));
    const out = await extract(llm, list);
    expect(out.failed.get(list[0].id)).toMatch(/validation/);
    expect(llm.calls).toHaveLength(2);
  });
});
