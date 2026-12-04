import type { LlmProvider } from './provider.ts';

/** Test double: returns canned responses produced by a handler. */
export class MockProvider implements LlmProvider {
  readonly name = 'mock';
  readonly calls: { prompt: string; schema: object }[] = [];
  constructor(private readonly handler: (prompt: string, schema: object, call: number) => unknown | Promise<unknown>) {}

  async runJson(prompt: string, schema: object): Promise<unknown> {
    this.calls.push({ prompt, schema });
    return this.handler(prompt, schema, this.calls.length);
  }
}
