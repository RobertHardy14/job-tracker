import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { LlmError, type LlmProvider } from './provider.ts';

const execFileAsync = promisify(execFile);
const TIMEOUT_MS = 5 * 60_000;

export interface CodexOptions {
  /** Explicit codex binary; auto-detected when empty. */
  codexPath?: string;
  model?: string;
  reasoningEffort?: 'low' | 'medium' | 'high';
  /** Scratch dir for schema/output files and the empty working root. */
  tmpDir: string;
}

/** Finds codex: explicit path, then PATH, then the Codex desktop app's bundled CLI. */
export function detectCodexPath(explicit?: string): string | null {
  if (explicit) return fs.existsSync(explicit) ? explicit : null;
  const exe = process.platform === 'win32' ? 'codex.exe' : 'codex';
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, exe);
    if (fs.existsSync(candidate)) return candidate;
  }
  const binRoot = process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin') : '';
  if (binRoot && fs.existsSync(binRoot)) {
    const found = fs
      .readdirSync(binRoot)
      .map((d) => path.join(binRoot, d, exe))
      .filter((p) => fs.existsSync(p))
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    if (found.length) return found[0];
  }
  return null;
}

export function buildCodexArgs(o: { workDir: string; schemaFile: string; outFile: string; model?: string; reasoningEffort?: string }): string[] {
  const args = [
    'exec',
    '-',
    '--ephemeral',
    '--ignore-user-config',
    '--ignore-rules',
    '--skip-git-repo-check',
    '--sandbox',
    'read-only',
    '--color',
    'never',
    '--json',
    '-C',
    o.workDir,
    '--output-schema',
    o.schemaFile,
    '-o',
    o.outFile,
  ];
  if (o.reasoningEffort) args.push('-c', `model_reasoning_effort="${o.reasoningEffort}"`);
  if (o.model) args.push('-m', o.model);
  return args;
}

/** Extracts a human-readable error from codex's JSONL event stream without echoing email content. */
export function errorFromEvents(stdout: string): string | null {
  let message: string | null = null;
  for (const line of stdout.split('\n')) {
    if (!line.startsWith('{')) continue;
    try {
      const ev = JSON.parse(line);
      if (ev.type === 'error' && ev.message) message = String(ev.message);
      if (ev.type === 'turn.failed' && ev.error?.message) message = String(ev.error.message);
    } catch {
      // ignore partial lines
    }
  }
  return message;
}

function isFatal(message: string): boolean {
  return /usage limit|rate limit|quota|log ?in|unauthori[sz]ed|401|403/i.test(message);
}

export class CodexProvider implements LlmProvider {
  readonly name = 'codex';
  constructor(private readonly opts: CodexOptions) {}

  binary(): string {
    const bin = detectCodexPath(this.opts.codexPath);
    if (!bin) throw new LlmError('Codex CLI not found. Install the Codex app or set CODEX_PATH in .env.', true);
    return bin;
  }

  /** Returns whether codex is installed and logged in with ChatGPT. */
  async status(): Promise<{ found: boolean; path: string | null; loggedIn: boolean; detail: string }> {
    const bin = detectCodexPath(this.opts.codexPath);
    if (!bin) return { found: false, path: null, loggedIn: false, detail: 'Codex CLI not found' };
    try {
      const { stdout, stderr } = await execFileAsync(bin, ['login', 'status'], { timeout: 20_000, windowsHide: true });
      const detail = `${stdout}${stderr}`.trim();
      return { found: true, path: bin, loggedIn: /logged in/i.test(detail) && !/not logged in/i.test(detail), detail };
    } catch (err) {
      return { found: true, path: bin, loggedIn: false, detail: (err as Error).message };
    }
  }

  async runJson(prompt: string, schema: object, signal?: AbortSignal): Promise<unknown> {
    const bin = this.binary();
    const dir = path.join(this.opts.tmpDir, `codex-${randomUUID()}`);
    const workDir = path.join(dir, 'work');
    fs.mkdirSync(workDir, { recursive: true });
    const schemaFile = path.join(dir, 'schema.json');
    const outFile = path.join(dir, 'out.json');
    fs.writeFileSync(schemaFile, JSON.stringify(schema));

    try {
      const args = buildCodexArgs({ workDir, schemaFile, outFile, model: this.opts.model, reasoningEffort: this.opts.reasoningEffort });
      const { code, stdout } = await new Promise<{ code: number | null; stdout: string }>((resolve, reject) => {
        const child = spawn(bin, args, { cwd: workDir, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], signal, timeout: TIMEOUT_MS });
        let out = '';
        child.stdout.on('data', (d) => (out += d));
        child.stderr.resume(); // stderr echoes the prompt (email text); never log it.
        child.on('error', reject);
        child.on('close', (c) => resolve({ code: c, stdout: out }));
        child.stdin.end(prompt);
      });

      if (code !== 0 || !fs.existsSync(outFile)) {
        const msg = errorFromEvents(stdout) ?? `Codex exited with code ${code}`;
        throw new LlmError(`Codex: ${msg}`, isFatal(msg));
      }
      const text = fs.readFileSync(outFile, 'utf8').trim();
      try {
        return JSON.parse(text);
      } catch {
        throw new LlmError('Codex returned a response that is not valid JSON');
      }
    } catch (err) {
      if (err instanceof LlmError) throw err;
      if ((err as Error).name === 'AbortError') throw new LlmError('Cancelled', true);
      throw new LlmError(`Codex failed to run: ${(err as Error).message}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}
