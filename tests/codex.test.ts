import { describe, expect, it } from 'vitest';
import { buildCodexArgs, errorFromEvents } from '../server/llm/codex.ts';

describe('buildCodexArgs', () => {
  it('runs read-only, ephemeral, without user config, with a forced schema', () => {
    const args = buildCodexArgs({ workDir: 'W', schemaFile: 'S', outFile: 'O', reasoningEffort: 'low', model: 'm1' });
    expect(args.slice(0, 2)).toEqual(['exec', '-']);
    for (const flag of ['--ephemeral', '--ignore-user-config', '--skip-git-repo-check', '--json']) expect(args).toContain(flag);
    expect(args.join(' ')).toContain('--sandbox read-only');
    expect(args.join(' ')).toContain('-C W --output-schema S -o O');
    expect(args.join(' ')).toContain('-c model_reasoning_effort="low" -m m1');
    expect(args).not.toContain('--dangerously-bypass-approvals-and-sandbox');
  });
});

describe('errorFromEvents', () => {
  it('extracts the last error message from the JSONL stream', () => {
    const out = [
      '{"type":"thread.started","thread_id":"x"}',
      'not json',
      '{"type":"error","message":"stream hiccup"}',
      '{"type":"turn.failed","error":{"message":"You have hit your usage limit"}}',
    ].join('\n');
    expect(errorFromEvents(out)).toBe('You have hit your usage limit');
    expect(errorFromEvents('')).toBeNull();
  });
});
