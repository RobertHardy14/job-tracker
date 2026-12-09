# Job Tracker – agent notes

## Commands
- Install: `npm install` (npm 11 blocks install scripts; not needed: msal-node-extensions ships prebuilt DPAPI binaries,
  keytar is only used on macOS/Linux, Vite 8 uses rolldown).
- Dev server: `npm run dev` → http://127.0.0.1:3000 (Express + Vite middleware, one origin).
- Verify before finishing: `npm run typecheck` and `npm test` (and `npm run build` for UI changes).
- Run against a throwaway database: set `DATA_DIR=<dir>` (and `PORT`) in the environment.

## Architecture
- `server/mail`: MSAL public client (authority `consumers`, scopes `Mail.Read User.Read offline_access`), DPAPI token
  cache, Graph client reading `inbox` and `junkemail` with `Prefer: outlook.body-content-type="text"`.
- `server/llm`: provider-agnostic behind `LlmProvider.runJson` (`provider.ts`). `select.ts` picks Gemini when
  `GEMINI_API_KEY` is set, else Codex; `LLM_PROVIDER` env forces one. `gemini.ts` calls the Gemini REST API
  (`x-goog-api-key` header, `responseSchema` after `toGeminiSchema` converts nullable unions/strips
  `additionalProperties`); free tier, key from aistudio.google.com. 429/4xx are fatal (stop the AI phase, mail stays
  queued). `codex.ts`: spawns `codex exec - --ephemeral --ignore-user-config --ignore-rules --skip-git-repo-check
  --sandbox read-only --json -C <empty dir> --output-schema <file> -o <file> -c model_reasoning_effort="low"`.
  The prompt goes over stdin. Never log codex stderr: it echoes the prompt (email content).
- `server/pipeline`: prefilter (regex) → screen (AI, batches of 100, metadata + preview) → extract (AI, batches of 15,
  cleaned body) → matching/merge (conversation id → normalized company + role similarity → non-ATS sender domain).
  Failed batches retry once, then split in half; fatal Codex errors (usage limit, not logged in) stop the AI phase and
  leave emails queued. Emails give up after 3 attempts and move to Review.
- Agency mediation: `applications.agency` is the consultancy/staffing firm, only when distinct from `company` (the end
  client; if the client is unnamed the application is created under the agency's name and `agency` stays null).
  `keyMatches` in matching.ts bridges the two naming phases (email's agency ↔ app's company_key, email's company ↔
  app's agency) but never agency↔agency, which is too weak. When the client is revealed, `applyUpdate` promotes
  company to the client and records the agency — unless the user edited agency/company away. All editable in the drawer.
- Contacts (`server/pipeline/contacts.ts`): per-application people, materialized in `applyUpdate` — human senders
  (impersonal aliases/ATS domains excluded) and AI-extracted email signers (`signer_name`/`signer_title`). Idempotent
  by email/name; never auto-deleted, so re-evaluation or unlinking leaves them in place. One-time backfill runs in the
  Repo constructor (marker `contactsBackfilled` in settings). Manual contacts protect an application from
  `deleteEmptyApplications`; merges move contacts and dedupe them.
- Watermark per folder = fetch start time; next fetch uses watermark − 1h; dedupe on `internetMessageId`.
- SQLite via built-in `node:sqlite` (`data/tracker.db`).
- Unseen tracking: `applications.seen_at` (set when the drawer opens / on manual edits) vs `events.created_at`
  (when the event entered the tracker). `listApplications` returns `unseen` = 'new' | 'updated'. Re-evaluation
  preserves `created_at` via `dedupe_key` so rebuilt timelines don't re-flag; `deleteEmptyApplications` runs
  AFTER re-analysis so re-linked applications keep their id. `markNoResponse` writes a timeline event, covers
  applied/acknowledged (`noResponseDays`, default 15) and assessment/interview (`noResponseInProcessDays`,
  default 30), and counts silence from the latest of `last_update_at` or a scheduled interview/assessment —
  a future scheduled interview keeps the application out of no_response.
- API rejects Host headers other than 127.0.0.1/localhost (DNS-rebinding protection).

## Findings
- `codex exec` with ChatGPT login: ~10–18 s per call, ~16k tokens per call (mostly fixed overhead), so batching matters.
  Verified with real calls: correct EN/ES classification, and it ignored a prompt-injection attempt in an email.
- ChatGPT's own Outlook connector rejects personal Outlook.com accounts; personal Microsoft accounts can't register Entra
  apps without an Azure tenant (hence the free Azure account step in README).
