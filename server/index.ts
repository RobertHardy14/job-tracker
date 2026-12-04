import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { createApp } from './app.ts';
import { config } from './config.ts';
import { Repo } from './db.ts';
import { CodexProvider } from './llm/codex.ts';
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
const refresh = new RefreshService(repo, () => new GraphMailSource(() => auth.getAccessToken()), codex);

const app = createApp({
  repo,
  refresh,
  auth,
  codexStatus: () => codex.status(),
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
