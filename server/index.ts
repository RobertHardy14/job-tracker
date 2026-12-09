import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { createApp } from './app.ts';
import { config } from './config.ts';
import { Repo } from './db.ts';
import { CodexProvider } from './llm/codex.ts';
import { GeminiProvider } from './llm/gemini.ts';
import { resolveProviderChoice } from './llm/select.ts';
import type { LlmProvider } from './llm/provider.ts';
import { MailAuth } from './mail/auth.ts';
import { GraphMailSource } from './mail/graph.ts';
import { RefreshService } from './pipeline/refresh.ts';

fs.mkdirSync(config.dataDir, { recursive: true });
const repo = new Repo(path.join(config.dataDir, 'tracker.db'));
repo.failStaleRuns();

const auth = new MailAuth(config.msClientId, config.dataDir);
const codex = new CodexProvider({
  codexPath: config.codexPath,
  model: config.codexModel,
  reasoningEffort: 'low',
  tmpDir: path.join(config.dataDir, 'tmp'),
});
const providerChoice = resolveProviderChoice({ llmProvider: config.llmProvider, geminiApiKey: config.geminiApiKey });
const llm: LlmProvider =
  providerChoice === 'gemini' ? new GeminiProvider({ apiKey: config.geminiApiKey, model: config.geminiModel }) : codex;
console.log(`LLM provider: ${providerChoice}${providerChoice === 'gemini' ? ` (${config.geminiModel})` : ''}`);
const refresh = new RefreshService(repo, () => new GraphMailSource(() => auth.getAccessToken()), llm);

const app = createApp({
  repo,
  refresh,
  auth,
  codexStatus: () => codex.status(),
  llmStatus: async () => {
    if (providerChoice === 'gemini') {
      return {
        provider: 'gemini',
        ready: !!config.geminiApiKey,
        detail: config.geminiApiKey ? `Gemini API key configured (${config.geminiModel}, free tier)` : 'GEMINI_API_KEY is not set in .env',
      };
    }
    const c = await codex.status();
    return { provider: 'codex', ready: c.loggedIn, detail: c.detail };
  },
  allowedHosts: ['127.0.0.1', 'localhost'],
});

if (config.prod) {
  const dist = path.join(config.root, 'dist', 'web');
  if (!fs.existsSync(dist)) throw new Error('Run "npm run build" first.');
  app.use(express.static(dist));
  app.get('/{*splat}', (_req, res) => res.sendFile(path.join(dist, 'index.html')));
} else {
  const { createServer } = await import('vite');
  const vite = await createServer({
    configFile: path.join(config.root, 'vite.config.ts'),
    server: { middlewareMode: true },
    appType: 'spa',
  });
  app.use(vite.middlewares);
}

app.listen(config.port, config.host, () => {
  console.log(`Job Tracker running at http://${config.host}:${config.port}`);
  if (!config.msClientId) console.log('MS_CLIENT_ID is not set yet: see README "One-time setup".');
});
