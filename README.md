# Job Tracker

A private, local-only web app that keeps track of your job applications from your Outlook.com mailbox.

Click **Refresh** and it:

1. Reads new messages from your **Inbox and Junk** folders via Microsoft Graph (read-only, `Mail.Read`).
2. Drops obvious noise (job-alert digests, newsletters, promos) with free keyword rules.
3. Asks an AI — **Gemini's free tier** (no subscription) or **Codex on your ChatGPT plan** — to screen the rest and
   read the relevant ones, in English or Spanish.
4. Creates or updates applications with a timeline: applied → acknowledged → assessment → interview → offer / **rejected**.

Unclear emails go to **Review**; noise goes to **Ignored** (one click to track it if the AI got it wrong). Emails found in
Junk are badged, and the Settings tab builds a **Safe senders** list so future job mail stays out of Junk.

The server only listens on `127.0.0.1`; nothing is deployed.

## One-time setup

### 1. Azure app registration (free, same Microsoft account)

This gives the app read-only access to your mailbox. Your email address doesn't change.

1. Create a free Azure account at <https://azure.microsoft.com/free> **signed in with your Outlook/Hotmail account**.
   The card is only for identity verification; app registrations are free.
2. In the Azure portal open **Microsoft Entra ID → App registrations → New registration**:
   - Name: `Job Tracker`
   - Supported account types: **Personal Microsoft accounts only**
   - Redirect URI: platform **Public client/native (mobile & desktop)**, value `http://localhost`
3. In the new app open **Authentication** and set **Allow public client flows** to **Yes**. Save.
4. Open **API permissions → Add a permission → Microsoft Graph → Delegated permissions**, add **Mail.Read**
   (User.Read is already there). No admin consent is needed for a personal account.
5. Copy the **Application (client) ID** from the Overview page.

### 2. Configure and run

```powershell
copy .env.example .env      # then paste the client ID into MS_CLIENT_ID
npm install
npm run dev                 # http://127.0.0.1:3000
```

Open **Settings → Connect Outlook**. A browser tab opens on Microsoft's sign-in page. Sign in once; the token is cached
encrypted with Windows DPAPI in `data/msal-cache.bin` and refreshed silently afterwards.

### 3. AI provider: Gemini (free) or Codex (ChatGPT plan)

**Gemini (recommended, no subscription):** create a free API key at [aistudio.google.com](https://aistudio.google.com)
(no credit card) and set `GEMINI_API_KEY` in `.env`. The free tier's daily quota is far beyond what a personal job
search needs. `GEMINI_MODEL` overrides the default model.

**Codex (alternative):** the app can instead run the Codex CLI that ships with the Codex desktop app, signed in with
your ChatGPT plan. If not signed in, run `codex login` and choose **Sign in with ChatGPT**. To use a specific binary
or model, set `CODEX_PATH` / `CODEX_MODEL` in `.env`.

When both are configured, Gemini wins; force one with `LLM_PROVIDER=gemini|codex` in `.env`.

## Using it

- **Refresh**: the first run looks back 30 days (configurable in Settings). Later runs fetch only new mail (with a 1-hour
  overlap; duplicates are detected, including mail you moved from Junk to Inbox).
- Outlook.com deletes Junk mail after about 10 days, so refresh **at least weekly**. The app warns you when it's been
  more than 7 days. Emails already fetched are kept locally.
- Applications with no reply for 30 days (configurable) become **No response**.
- Changing an application's status by hand **locks** it so later emails don't override it (toggle in the drawer).
- If the AI provider hits its usage limit, the refresh stops cleanly and the remaining emails are processed next time.

## Privacy and safety

- Mail access is read-only (`Mail.Read`); the code only issues GET requests to Graph.
- Email text you scan is sent to the configured AI provider (Google's Gemini API, or OpenAI through your ChatGPT
  account), under that provider's data terms.
- With Codex, it runs with `--sandbox read-only`, `--ephemeral`, `--ignore-user-config` in an empty temp folder. Either
  way, output is constrained to a strict JSON schema and email content is treated as untrusted data in the prompt.
- Everything else (database, tokens) stays in `data/`, which is git-ignored.

## Scripts

| Command             | What it does                                        |
| ------------------- | --------------------------------------------------- |
| `npm run dev`       | Server + Vite dev middleware on 127.0.0.1:3000      |
| `npm run build`     | Builds the web UI into `dist/web`                   |
| `npm start`         | Serves the built UI (`npm run build` first)         |
| `npm test`          | Unit and integration tests (Vitest, no network)     |
| `npm run typecheck` | TypeScript check                                    |
