import express, { type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import type { Repo } from './db.ts';
import type { AuthStatus } from './mail/auth.ts';
import { ATS_DOMAINS } from './pipeline/domains.ts';
import { mergeApplications, normalizeCompany } from './pipeline/matching.ts';
import { confirmEmail, type RefreshService } from './pipeline/refresh.ts';
import { APPLICATION_STATUSES, EMAIL_STATUSES, RULE_TYPES, type EmailRow } from './types.ts';

export interface AppDeps {
  repo: Repo;
  refresh: RefreshService;
  auth: {
    status(): Promise<AuthStatus>;
    connect(): void;
    disconnect(): Promise<void>;
  };
  codexStatus(): Promise<{ found: boolean; path: string | null; loggedIn: boolean; detail: string }>;
  llmStatus(): Promise<{ provider: string; ready: boolean; detail: string }>;
  /** Hostnames accepted in the Host header (DNS-rebinding protection). */
  allowedHosts?: string[];
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const id = (req: Request) => {
  const n = Number(req.params.id);
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, 'Invalid id');
  return n;
};

const body = <T extends z.ZodType>(schema: T, req: Request): z.infer<T> => {
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) throw new HttpError(400, parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
  return parsed.data;
};

/** Email shape for the UI: no full body (it can be large), parsed triage. */
function publicEmail(e: EmailRow) {
  const { body_text: _body, triage_json, ...rest } = e;
  return { ...rest, triage: triage_json ? JSON.parse(triage_json) : null };
}

const applicationInput = z.object({
  company: z.string().trim().min(1).max(200),
  agency: z.string().trim().max(200).nullable().optional(),
  role: z.string().trim().max(200).nullable().optional(),
  location: z.string().trim().max(200).nullable().optional(),
  status: z.enum(APPLICATION_STATUSES),
  applied_at: z.iso.datetime().optional(),
  notes: z.string().max(5000).optional(),
});

const contactInput = z.object({
  name: z.string().trim().min(1).max(200),
  email: z.string().trim().max(254).nullable().optional(),
  role: z.string().trim().max(200).nullable().optional(),
  notes: z.string().max(2000).optional(),
});
const contactPatch = contactInput.partial();

const applicationPatch = applicationInput.partial().extend({ status_locked: z.boolean().optional() });

const confirmInput = z.object({
  company: z.string().trim().min(1).max(200),
  role: z.string().trim().max(200).nullable().optional(),
  status: z.enum(EMAIL_STATUSES),
  applicationId: z.number().int().positive().nullable().optional(),
});

const ruleInput = z.object({
  name: z.string().trim().min(1).max(120),
  instruction: z.string().trim().min(1).max(1500),
  type: z.enum(RULE_TYPES),
  enabled: z.boolean().optional(),
});
const rulePatch = ruleInput.partial();

const settingsPatch = z.object({
  lookbackDays: z.number().int().min(1).max(365).optional(),
  noResponseDays: z.number().int().min(1).max(365).optional(),
  noResponseInProcessDays: z.number().int().min(1).max(365).optional(),
  extraDropPatterns: z.array(z.string().max(300)).max(200).optional(),
  extraKeepPatterns: z.array(z.string().max(300)).max(200).optional(),
  safeSendersAdded: z.array(z.string().max(253)).max(1000).optional(),
});

export function createApp(deps: AppDeps) {
  const { repo, refresh } = deps;
  const app = express();
  const allowed = new Set(deps.allowedHosts ?? []);

  app.use((req, res, next) => {
    if (allowed.size && !allowed.has(req.hostname)) return res.status(403).json({ error: 'Forbidden host' });
    next();
  });
  app.use('/api', express.json({ limit: '1mb' }));
  const api = express.Router();
  app.use('/api', api);

  // ---- health / auth
  api.get('/health', async (_req, res) => {
    const [auth, codex, llm] = await Promise.all([deps.auth.status(), deps.codexStatus(), deps.llmStatus()]);
    res.json({ auth, codex: { found: codex.found, loggedIn: codex.loggedIn, path: codex.path }, llm });
  });
  api.get('/auth/status', async (_req, res) => res.json(await deps.auth.status()));
  api.post('/auth/connect', (_req, res) => {
    deps.auth.connect();
    res.status(202).json({ started: true });
  });
  api.post('/auth/disconnect', async (_req, res) => {
    await deps.auth.disconnect();
    res.json({ ok: true });
  });

  // ---- refresh
  api.post('/refresh', (_req, res) => {
    if (!refresh.start()) throw new HttpError(409, 'A refresh is already running');
    res.status(202).json(refresh.status());
  });
  api.get('/refresh/status', (_req, res) => {
    res.json({ progress: refresh.status(), lastRun: repo.lastRun() ?? null, lastSuccessAt: repo.lastSuccessfulRunAt() });
  });

  // ---- applications
  api.get('/applications', (_req, res) => res.json(repo.listApplications()));
  api.get('/applications/:id', (req, res) => {
    const a = repo.getApplication(id(req));
    if (!a) throw new HttpError(404, 'Application not found');
    res.json({
      ...a,
      events: repo.eventsForApplication(a.id),
      emails: repo.emailsForApplication(a.id).map(publicEmail),
      contacts: repo.contactsForApplication(a.id),
    });
  });
  api.post('/applications', (req, res) => {
    const input = body(applicationInput, req);
    const now = new Date().toISOString();
    const created = repo.createApplication({
      company: input.company,
      company_key: normalizeCompany(input.company),
      agency: input.agency || null,
      role: input.role || null,
      location: input.location || null,
      status: input.status,
      applied_at: input.applied_at ?? now,
      last_update_at: input.applied_at ?? now,
      notes: input.notes ?? '',
      created_from: 'manual',
    });
    res.status(201).json(created);
  });
  api.patch('/applications/:id', (req, res) => {
    const appId = id(req);
    const prev = repo.getApplication(appId);
    if (!prev) throw new HttpError(404, 'Application not found');
    const { status_locked, company, ...rest } = body(applicationPatch, req);
    repo.updateApplication(appId, {
      ...rest,
      ...(company !== undefined && { company, company_key: normalizeCompany(company) }),
      ...(status_locked !== undefined && { status_locked: status_locked ? 1 : 0 }),
      // A manual status change pins the status so later emails don't silently override it.
      ...(rest.status !== undefined && status_locked === undefined && { status_locked: 1 }),
    })!;
    if (rest.status && rest.status !== prev.status) {
      repo.addEvent({
        application_id: appId,
        email_id: null,
        status: rest.status,
        date: new Date().toISOString(),
        summary: `Status set manually (${prev.status} → ${rest.status})`,
      });
    }
    // You're looking at it right now, so your own edit doesn't flag it as unseen.
    repo.markSeen(appId);
    res.json(repo.getApplication(appId));
  });
  api.post('/applications/:id/seen', (req, res) => {
    const appId = id(req);
    if (!repo.getApplication(appId)) throw new HttpError(404, 'Application not found');
    repo.markSeen(appId);
    res.json(repo.getApplication(appId));
  });
  api.delete('/applications/:id', (req, res) => {
    repo.deleteApplication(id(req));
    res.status(204).end();
  });
  api.post('/applications/:id/merge', (req, res) => {
    const { intoId } = body(z.object({ intoId: z.number().int().positive() }), req);
    const sourceId = id(req);
    if (sourceId === intoId) throw new HttpError(400, 'Choose a different application to merge into');
    if (!repo.getApplication(sourceId) || !repo.getApplication(intoId)) throw new HttpError(404, 'Application not found');
    res.json(mergeApplications(repo, sourceId, intoId));
  });

  // ---- contacts
  api.post('/applications/:id/contacts', (req, res) => {
    const appId = id(req);
    if (!repo.getApplication(appId)) throw new HttpError(404, 'Application not found');
    const input = body(contactInput, req);
    res.status(201).json(
      repo.addContact({
        application_id: appId,
        name: input.name,
        email: input.email || null,
        role: input.role || null,
        notes: input.notes ?? '',
        source: 'manual',
      }),
    );
  });
  api.patch('/contacts/:id', (req, res) => {
    const contact = repo.getContact(id(req));
    if (!contact) throw new HttpError(404, 'Contact not found');
    const input = body(contactPatch, req);
    res.json(
      repo.updateContact(contact.id, {
        ...(input.name !== undefined && { name: input.name }),
        ...(input.email !== undefined && { email: input.email || null }),
        ...(input.role !== undefined && { role: input.role || null }),
        ...(input.notes !== undefined && { notes: input.notes }),
      }),
    );
  });
  api.delete('/contacts/:id', (req, res) => {
    if (!repo.getContact(id(req))) throw new HttpError(404, 'Contact not found');
    repo.deleteContact(id(req));
    res.status(204).end();
  });

  // ---- rulebook and re-evaluation
  api.get('/rules', (_req, res) => res.json(repo.listRules()));
  api.post('/rules', (req, res) => res.status(201).json(repo.createRule(body(ruleInput, req))));
  api.patch('/rules/:id', (req, res) => {
    const { enabled, ...rest } = body(rulePatch, req);
    const updated = repo.updateRule(id(req), { ...rest, ...(enabled !== undefined && { enabled: enabled ? 1 : 0 }) });
    if (!updated) throw new HttpError(404, 'Rule not found');
    res.json(updated);
  });
  api.delete('/rules/:id', (req, res) => {
    repo.deleteRule(id(req));
    res.status(204).end();
  });
  api.get('/reevaluate/preview', (req, res) => {
    const appId = req.query.applicationId ? Number(req.query.applicationId) : undefined;
    res.json({ count: refresh.reevaluateCount(appId) });
  });
  api.post('/reevaluate', (req, res) => {
    const { applicationId } = body(z.object({ applicationId: z.number().int().positive().optional() }), req);
    if (applicationId && !repo.getApplication(applicationId)) throw new HttpError(404, 'Application not found');
    if (!refresh.reevaluateCount(applicationId)) throw new HttpError(400, 'Nothing to re-evaluate');
    if (!refresh.startReevaluate(applicationId)) throw new HttpError(409, 'A refresh is already running');
    res.status(202).json(refresh.status());
  });

  // ---- email queues
  api.get('/review', (_req, res) => res.json(repo.listEmails(['review']).map(publicEmail)));
  api.get('/ignored', (_req, res) => res.json(repo.listEmails(['ignored', 'screened_out', 'prefiltered']).map(publicEmail)));
  api.post('/emails/:id/confirm', (req, res) => {
    const email = repo.getEmail(id(req));
    if (!email) throw new HttpError(404, 'Email not found');
    const input = body(confirmInput, req);
    const applicationId = confirmEmail(repo, email, { ...input, role: input.role ?? null });
    res.json({ applicationId });
  });
  api.post('/emails/:id/dismiss', (req, res) => {
    const email = repo.getEmail(id(req));
    if (!email) throw new HttpError(404, 'Email not found');
    repo.setEmailStage(email.id, 'ignored', { reason: 'Dismissed by you' });
    res.json({ ok: true });
  });
  api.post('/emails/:id/track', async (req, res) => {
    const email = repo.getEmail(id(req));
    if (!email) throw new HttpError(404, 'Email not found');
    if (email.stage === 'done') throw new HttpError(409, 'Email is already tracked');
    if (refresh.isRunning()) throw new HttpError(409, 'Wait for the current refresh to finish');
    const outcome = await refresh.reprocess(
      email.id,
      'The user says this email IS about one of their job applications. Classify it as application_update unless that is impossible.',
    );
    res.json({ outcome });
  });

  // ---- stats / settings / safe senders
  api.get('/stats', (_req, res) => {
    const byStatus = repo.statusCounts();
    const total = Object.values(byStatus).reduce((a, b) => a + b, 0);
    const waiting = (byStatus.applied ?? 0) + (byStatus.acknowledged ?? 0) + (byStatus.no_response ?? 0);
    res.json({
      total,
      byStatus,
      responseRate: total ? (total - waiting) / total : 0,
      emails: repo.stageCounts(),
    });
  });
  api.get('/settings', (_req, res) => res.json(repo.getSettings()));
  api.patch('/settings', (req, res) => res.json(repo.updateSettings(body(settingsPatch, req))));
  api.get('/safe-senders', (_req, res) => {
    const added = new Set(repo.getSettings().safeSendersAdded);
    const seen = repo.senderDomainsWithFolders().filter((d) => d.sender_domain);
    const inJunk = new Set(seen.filter((d) => d.in_junk).map((d) => d.sender_domain));
    const fromApps = seen
      .filter((d) => !ATS_DOMAINS.includes(d.sender_domain))
      .map((d) => ({ domain: d.sender_domain, source: 'application' as const }));
    const ats = ATS_DOMAINS.map((domain) => ({ domain, source: 'ats' as const }));
    const list = [...fromApps, ...ats].map((d) => ({ ...d, seenInJunk: inJunk.has(d.domain), added: added.has(d.domain) }));
    res.json(list.sort((a, b) => Number(b.seenInJunk) - Number(a.seenInJunk)));
  });

  api.use((_req, _res) => {
    throw new HttpError(404, 'Not found');
  });
  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    const status = err instanceof HttpError ? err.status : 500;
    if (status === 500) console.error(err);
    res.status(status).json({ error: err.message });
  });
  return app;
}
