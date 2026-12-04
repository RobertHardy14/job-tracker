export interface LlmProvider {
  readonly name: string;
  /** Runs one prompt and returns the parsed JSON that conforms to `schema`. */
  runJson(prompt: string, schema: object, signal?: AbortSignal): Promise<unknown>;
}

export class LlmError extends Error {
  constructor(
    message: string,
    /** True when retrying later can't help right now (usage limit, not logged in, binary missing). */
    readonly fatal = false,
  ) {
    super(message);
  }
}
