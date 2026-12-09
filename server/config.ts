import path from 'node:path';
import 'dotenv/config';

const root = path.resolve(import.meta.dirname, '..');

export const config = {
  root,
  port: Number(process.env.PORT || 3000),
  host: '127.0.0.1',
  prod: process.argv.includes('--prod'),
  dataDir: process.env.DATA_DIR?.trim() ? path.resolve(process.env.DATA_DIR.trim()) : path.join(root, 'data'),
  msClientId: process.env.MS_CLIENT_ID?.trim() || '',
  codexPath: process.env.CODEX_PATH?.trim() || '',
  codexModel: process.env.CODEX_MODEL?.trim() || '',
  geminiApiKey: process.env.GEMINI_API_KEY?.trim() || '',
  geminiModel: process.env.GEMINI_MODEL?.trim() || 'gemini-4-hydrogen',
  llmProvider: process.env.LLM_PROVIDER?.trim() || '',
};
