import { MAX_ATTEMPTS, type Repo } from '../db.ts';
import type { MailSource } from '../mail/graph.ts';
import { LlmError, type LlmProvider } from '../llm/provider.ts';
import type { LinkCandidate } from '../llm/prompts.ts';
import type { ApplicationRow, EmailRow, EmailStatus, ExtractResult, Folder, RuleRow } from '../types.ts';
import { applyUpdate, resolveMatch } from './matching.ts';
import { makePrefilter } from './prefilter.ts';
import { extract, link, screen, type LinkRequest } from './triage.ts';

export const MIN_CONFIDENCE = 0.6;
const OVERLAP_MS = 60 * 60_000;
const FOLDERS: Folder[] = ['inbox', 'junk'];

export type Phase = 'idle' | 'fetching' | 'filtering' | 'screening' | 'analyzing' | 'done';

export interface Progress {
  running: boolean;
  phase: Phase;
  startedAt: string | null;
  finishedAt: string | null;
  fetched: Record<Folder, number>;
  newEmails: number;
  prefiltered: number;
  screenedOut: number;
  toScreen: number;
  screened: number;
  toAnalyze: number;
  analyzed: number;
  created: number;
  updated: number;
  review: number;
  ignored: number;
  failed: number;
  errors: string[];
}

const emptyProgress = (): Progress => ({
  running: false,
  phase: 'idle',
  startedAt: null,
  finishedAt: null,
  fetched: { inbox: 0, junk: 0 },
  newEmails: 0,
  prefiltered: 0,
  screenedOut: 0,
  toScreen: 0,
  screened: 0,
  toAnalyze: 0,
  analyzed: 0,
  created: 0,
  updated: 0,
  review: 0,
  ignored: 0,
  failed: 0,
  errors: [],
});

export type Outcome = 'created' | 'updated' | 'review' | 'ignored';

export type IngestResult = { outcome: Outcome } | { error: string };

function toCandidates(repo: Repo, apps: ApplicationRow[]): LinkCandidate[] {
  return apps.map((a) => ({
    id: a.id,
    company: a.company,
    agency: a.agency,
    role: a.role,
    status: a.status,
    lastUpdate: a.last_update_at.slice(0, 10),
    domains: [...new Set(repo.emailsForApplication(a.id).map((e) => e.sender_domain).filter(Boolean))],
  }));
}

/**
 * Turns AI extractions into tracker updates. Clear matches (same thread, unambiguous company) are linked directly;
 * unclear ones are put to the AI together with the user's existing applications, and anything still uncertain goes to Review.
 * Emails are processed oldest first so earlier emails create the applications later ones attach to.
 */
export async function ingestExtractions(
  repo: Repo,
  llm: LlmProvider,
  emails: EmailRow[],
  results: Map<number, ExtractResult>,
  rules: RuleRow[],
): Promise<Map<number, IngestResult>> {
  const out = new Map<number, IngestResult>();
  const pending: { email: EmailRow; r: ExtractResult }[] = [];

  const apply = (email: EmailRow, r: ExtractResult, target: { applicationId?: number; forceNew?: boolean }) => {
    const matchedApp = target.applicationId ? repo.getApplication(target.applicationId) : undefined;
    const { applicationId, created } = applyUpdate(repo, {
      email,
      company: r.company ?? matchedApp?.company ?? 'Unknown',
      agency: r.agency ?? null,
      role: r.role,
      location: r.location,
      status: r.status!,
      summary: r.summary,
      scheduledAt: r.interview_at ?? null,
      signerName: r.signer_name ?? null,
      signerTitle: r.signer_title ?? null,
      ...target,
    });
    repo.setEmailStage(email.id, 'done', { reason: null, triage: r, applicationId });
    out.set(email.id, { outcome: created ? 'created' : 'updated' });
  };
  const toReview = (email: EmailRow, r: ExtractResult, reason: string) => {
    repo.setEmailStage(email.id, 'review', { reason, triage: r });
    out.set(email.id, { outcome: 'review' });
  };

  const resolve = (email: EmailRow, r: ExtractResult) => resolveMatch(repo, { email, company: r.company, agency: r.agency ?? null, role: r.role });
  const settle = (email: EmailRow, r: ExtractResult): boolean => {
    const res = resolve(email, r);
    if (res.kind === 'ambiguous') return false;
    if (res.kind === 'matched') apply(email, r, { applicationId: res.app.id });
    else if (!r.company) toReview(email, r, 'company unknown');
    else apply(email, r, { forceNew: true });
    return true;
  };

  for (const email of emails) {
    const r = results.get(email.id);
    if (!r) continue;
    if (r.category !== 'application_update') {
      repo.setEmailStage(email.id, 'ignored', { reason: `${r.category.replace(/_/g, ' ')}: ${r.summary}`, triage: r });
      out.set(email.id, { outcome: 'ignored' });
    } else if (!r.status || r.confidence < MIN_CONFIDENCE) {
      toReview(email, r, !r.status ? 'status unclear' : `low confidence (${r.confidence.toFixed(2)})`);
    } else if (!settle(email, r)) {
      pending.push({ email, r });
    }
  }

  // Candidates are recomputed now that this batch's clear matches have created their applications.
  const requests: LinkRequest[] = [];
  for (const { email, r } of pending) {
    if (settle(email, r)) continue;
    const res = resolve(email, r);
    if (res.kind === 'ambiguous') requests.push({ email, extraction: r, candidates: toCandidates(repo, res.candidates) });
  }
  if (!requests.length) return out;

  const extractionOf = new Map(requests.map((q) => [q.email.id, q.extraction]));
  const { results: links, failed } = await link(llm, requests, rules);
  for (const q of requests) {
    const r = extractionOf.get(q.email.id)!;
    const l = links.get(q.email.id);
    if (!l) {
      out.set(q.email.id, { error: failed.get(q.email.id) ?? 'AI returned no linking result' });
    } else if (l.confidence < MIN_CONFIDENCE) {
      toReview(q.email, r, `Couldn't decide which application this belongs to: ${l.reason}`);
    } else if (l.applicationId !== null && q.candidates.some((c) => c.id === l.applicationId)) {
      apply(q.email, r, { applicationId: l.applicationId });
    } else if (l.applicationId === null && r.company) {
      apply(q.email, r, { forceNew: true });
    } else {
      toReview(q.email, r, l.applicationId === null ? 'company unknown' : `Couldn't match this email to an application: ${l.reason}`);
    }
  }
  return out;
}

/** Manually confirms an email (from Review/Ignored) as an application update with user-provided fields. */
export function confirmEmail(
  repo: Repo,
  email: EmailRow,
  input: { company: string; role: string | null; status: EmailStatus; applicationId?: number | null },
): number {
  const prior = email.triage_json ? (JSON.parse(email.triage_json) as Partial<ExtractResult>) : {};
  const { applicationId } = applyUpdate(repo, {
    email,
    company: input.company,
    agency: prior.agency ?? null,
    role: input.role,
    location: prior.location ?? null,
    status: input.status,
    summary: prior.summary || `${input.status} (confirmed manually)`,
    scheduledAt: prior.interview_at ?? null,
    signerName: prior.signer_name ?? null,
    signerTitle: prior.signer_title ?? null,
    applicationId: input.applicationId,
  });
  repo.setEmailStage(email.id, 'done', { reason: 'Confirmed by you', applicationId });
  return applicationId;
}

export class RefreshService {
  private progress: Progress = emptyProgress();
  private current: Promise<void> | null = null;

  constructor(
    private readonly repo: Repo,
    private readonly mail: () => MailSource,
    private readonly llm: LlmProvider,
    private readonly now: () => Date = () => new Date(),
  ) {}

  status(): Progress {
    return structuredClone(this.progress);
  }

  isRunning(): boolean {
    return !!this.current;
  }

  /** Starts a refresh in the background. Returns false if one is already running. */
  start(): boolean {
    if (this.current) return false;
    this.current = this.run().finally(() => {
      this.current = null;
    });
    return true;
  }

  /** Runs a refresh to completion (used by start() and tests). */
  async run(): Promise<void> {
    const p: Progress = (this.progress = { ...emptyProgress(), running: true, phase: 'fetching', startedAt: this.now().toISOString() });
    const runId = this.repo.startRun();
    let status: 'success' | 'partial' | 'failed' = 'success';
    try {
      await this.fetch(p);
      this.prefilter(p);
      const llmOk = await this.screen(p);
      if (llmOk) await this.analyze(p);
      const settings = this.repo.getSettings();
      const cutoff = (days: number) => new Date(this.now().getTime() - days * 86_400_000).toISOString();
      this.repo.markNoResponse([
        { statuses: ['applied', 'acknowledged'], cutoffIso: cutoff(settings.noResponseDays), days: settings.noResponseDays },
        { statuses: ['assessment', 'interview'], cutoffIso: cutoff(settings.noResponseInProcessDays), days: settings.noResponseInProcessDays },
      ]);
      if (p.errors.length) status = 'partial';
    } catch (err) {
      status = 'failed';
      p.errors.push((err as Error).message);
    } finally {
      p.running = false;
      p.phase = 'done';
      p.finishedAt = this.now().toISOString();
      const { errors, ...counts } = p;
      this.repo.finishRun(runId, status, counts, errors.join('\n') || null);
    }
  }

  private async fetch(p: Progress) {
    const settings = this.repo.getSettings();
    const source = this.mail();
    const watermarks = { ...settings.watermarks };
    let anyOk = false;
    for (const folder of FOLDERS) {
      const wm = watermarks[folder];
      const fetchStart = this.now().toISOString();
      const since = wm
        ? new Date(Date.parse(wm) - OVERLAP_MS)
        : new Date(Date.parse(fetchStart) - settings.lookbackDays * 86_400_000);
      try {
        for await (const msg of source.listMessages(folder, since.toISOString())) {
          p.fetched[folder]++;
          if (this.repo.upsertEmail(msg).isNew) p.newEmails++;
        }
        // Next run starts from here (minus the overlap, which covers mail indexed late by Outlook).
        watermarks[folder] = fetchStart;
        anyOk = true;
      } catch (err) {
        p.errors.push(`${folder === 'junk' ? 'Junk' : 'Inbox'}: ${(err as Error).message}`);
      }
    }
    this.repo.updateSettings({ watermarks });
    if (!anyOk) throw new Error('Could not read Inbox or Junk');
  }

  private prefilter(p: Progress) {
    p.phase = 'filtering';
    const isNoise = makePrefilter(this.repo.getSettings());
    for (const email of this.repo.emailsByStage(['new'])) {
      const reason = isNoise(email);
      if (reason) {
        this.repo.setEmailStage(email.id, 'prefiltered', { reason });
        p.prefiltered++;
      }
    }
  }

  private recordFailure(p: Progress, email: EmailRow, message: string, stage: 'new' | 'relevant') {
    p.failed++;
    if (email.attempts + 1 >= MAX_ATTEMPTS) {
      this.repo.setEmailStage(email.id, 'review', { reason: `AI could not process this email: ${message}` });
    } else {
      this.repo.setEmailStage(email.id, stage, { reason: message, incrementAttempts: true });
    }
  }

  private handleLlmError(p: Progress, err: unknown): false {
    if (!(err instanceof LlmError)) throw err;
    p.errors.push(`${err.message} — remaining emails stay queued for the next Refresh.`);
    return false;
  }

  private async screen(p: Progress): Promise<boolean> {
    p.phase = 'screening';
    const queue = this.repo.emailsByStage(['new']);
    p.toScreen = queue.length;
    if (!queue.length) return true;
    try {
      const { results, failed } = await screen(this.llm, queue, (n) => (p.screened += n));
      for (const email of queue) {
        const r = results.get(email.id);
        if (r) {
          this.repo.setEmailStage(email.id, r.relevant ? 'relevant' : 'screened_out', { reason: r.reason });
          if (!r.relevant) p.screenedOut++;
        } else this.recordFailure(p, email, failed.get(email.id) ?? 'Unknown error', 'new');
      }
      return true;
    } catch (err) {
      return this.handleLlmError(p, err);
    }
  }

  /** Reads the given emails in full, links them to applications and records the outcomes in the progress counters. */
  private async analyzeEmails(p: Progress, queue: EmailRow[], hint?: string) {
    p.phase = 'analyzing';
    p.toAnalyze = queue.length;
    if (!queue.length) return;
    try {
      const rules = this.repo.enabledRules();
      const { results, failed } = await extract(this.llm, queue, hint, (n) => (p.analyzed += n), rules);
      const outcomes = await ingestExtractions(this.repo, this.llm, queue, results, rules);
      for (const email of queue) {
        const o = outcomes.get(email.id);
        if (o && 'outcome' in o) p[o.outcome]++;
        else this.recordFailure(p, email, (o && 'error' in o ? o.error : failed.get(email.id)) ?? 'Unknown error', 'relevant');
      }
    } catch (err) {
      this.handleLlmError(p, err);
    }
  }

  private analyze(p: Progress) {
    return this.analyzeEmails(p, this.repo.emailsByStage(['relevant']));
  }

  /** How many emails a re-evaluation would re-read with the AI. */
  reevaluateCount(applicationId?: number): number {
    return this.repo.emailsForReevaluate(applicationId).length;
  }

  /**
   * Re-reads emails with the current rulebook, in the background. Their old timeline entries are removed first; if the AI
   * can't finish (e.g. usage limit) the emails stay queued and the next Refresh completes the job.
   */
  startReevaluate(applicationId?: number): boolean {
    if (this.current) return false;
    this.current = this.runReevaluate(applicationId).finally(() => {
      this.current = null;
    });
    return true;
  }

  async runReevaluate(applicationId?: number): Promise<void> {
    const p: Progress = (this.progress = { ...emptyProgress(), running: true, phase: 'analyzing', startedAt: this.now().toISOString() });
    try {
      const emails = this.repo.emailsForReevaluate(applicationId);
      const appIds = [...new Set(emails.map((e) => e.application_id).filter((id): id is number => id !== null))];
      this.repo.transaction(() => {
        this.repo.detachEmails(emails.map((e) => e.id));
        this.repo.resetApplicationStatuses(appIds);
      });
      await this.analyzeEmails(p, this.repo.emailsByStage(['relevant']));
      // Delete applications only after the emails were re-read, so ones that re-link keep their identity (id, notes, seen state).
      this.repo.deleteEmptyApplications(appIds);
    } catch (err) {
      p.errors.push((err as Error).message);
    } finally {
      p.running = false;
      p.phase = 'done';
      p.finishedAt = this.now().toISOString();
    }
  }

  /** Re-runs the AI on one email (e.g. "Actually track this"). */
  async reprocess(emailId: number, hint?: string): Promise<Outcome> {
    const email = this.repo.getEmail(emailId);
    if (!email) throw new Error('Email not found');
    const rules = this.repo.enabledRules();
    const { results, failed } = await extract(this.llm, [email], hint, undefined, rules);
    const r = results.get(email.id);
    if (!r) throw new Error(failed.get(email.id) ?? 'AI returned no result');
    const o = (await ingestExtractions(this.repo, this.llm, [email], results, rules)).get(email.id);
    if (!o || 'error' in o) throw new Error(o && 'error' in o ? o.error : 'AI returned no result');
    return o.outcome;
  }
}
