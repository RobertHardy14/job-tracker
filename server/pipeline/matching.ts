import type { Repo } from '../db.ts';
import type { ApplicationRow, ApplicationStatus, EmailRow, EmailStatus } from '../types.ts';
import { dedupeContacts, recordEmailContacts } from './contacts.ts';
import { GENERIC_DOMAINS } from './domains.ts';

const LEGAL_SUFFIXES = new Set([
  'inc', 'llc', 'ltd', 'limited', 'corp', 'corporation', 'co', 'company', 'plc', 'gmbh', 'ag', 'bv', 'nv',
  'sa', 'sl', 'sas', 'sapi', 'sab', 'srl', 'sac', 'de', 'cv', 'rl', 'spa', 'oy', 'ab', 'as', 'pty',
]);

function fold(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

export function normalizeCompany(name: string): string {
  const tokens = fold(name)
    .replace(/\./g, '')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
  while (tokens.length > 1 && LEGAL_SUFFIXES.has(tokens[tokens.length - 1])) tokens.pop();
  return tokens.join(' ');
}

const ROLE_STOPWORDS = new Set(['de', 'del', 'la', 'el', 'en', 'y', 'and', 'of', 'the', 'for', 'a', 'sr', 'jr', 'remote', 'remoto', 'hybrid', 'hibrido']);

function roleTokens(role: string): Set<string> {
  return new Set(
    fold(role)
      .replace(/[^a-z0-9]+/g, ' ')
      .split(' ')
      .filter((t) => t && !ROLE_STOPWORDS.has(t)),
  );
}

/** Jaccard similarity of meaningful role tokens, 0..1. */
export function roleSimilarity(a: string, b: string): number {
  const x = roleTokens(a);
  const y = roleTokens(b);
  if (!x.size || !y.size) return 0;
  let inter = 0;
  for (const t of x) if (y.has(t)) inter++;
  return inter / (x.size + y.size - inter);
}

const FINAL_RANK = 5;
/** Re-engagement threshold: after an offer or withdrawal, only assessment or better reopens an application. */
const REOPEN_RANK = 3;

/** Statuses an email can move an application to. Automated screening is a tag on the application, not a status. */
export type ProgressStatus = Exclude<EmailStatus, 'screening'>;

const RANK: Record<ApplicationStatus, number> = {
  no_response: 0,
  applied: 1,
  acknowledged: 2,
  assessment: 3,
  interview: 4,
  offer: FINAL_RANK,
  rejected: FINAL_RANK,
  withdrawn: FINAL_RANK,
};

/** Decides the application's status after an email event. A rejection is permanent. */
export function nextStatus(app: Pick<ApplicationRow, 'status' | 'last_update_at' | 'status_locked'>, incoming: ProgressStatus, eventDate: string): ApplicationStatus {
  if (app.status_locked || app.status === 'rejected') return app.status;
  if (app.status === 'no_response') return incoming;
  const current = RANK[app.status];
  const next = RANK[incoming];
  const isFinal = current === FINAL_RANK;
  if (eventDate >= app.last_update_at) {
    // Newer email: forward moves win; after a final outcome only a real re-engagement reopens it.
    return next >= current || (isFinal && next >= REOPEN_RANK) ? incoming : app.status;
  }
  // Older email processed late: it can only fill in progress that's missing.
  return next > current && !isFinal ? incoming : app.status;
}

export interface MatchInput {
  email: Pick<EmailRow, 'id' | 'conversation_id' | 'sender_domain'>;
  company: string;
  /** Recruiting agency/consultancy extracted from the email, when distinct from the company. */
  agency?: string | null;
  role: string | null;
}

/**
 * Applications tied to the email's keys. Besides the exact company match, two bridges link the agency-mediated
 * versions of one process: the application was created under the agency's name and the email's agency matches it
 * (client not yet revealed), or the application already records the agency and the email is about the agency itself.
 * Agency-to-agency is deliberately NOT a match: one agency can mediate for several clients at once.
 */
function keyMatches(repo: Repo, key: string, agencyKey: string): ApplicationRow[] {
  return repo.listApplications().filter((a) => {
    const appAgency = a.agency ? normalizeCompany(a.agency) : '';
    if (key && (a.company_key === key || appAgency === key)) return true;
    if (agencyKey && a.company_key === agencyKey) return true;
    return false;
  });
}

export function findApplication(repo: Repo, input: MatchInput): ApplicationRow | null {
  const byConversation = repo.applicationIdForConversation(input.email.conversation_id, input.email.id);
  if (byConversation) return repo.getApplication(byConversation) ?? null;

  const key = normalizeCompany(input.company);
  const agencyKeyRaw = input.agency ? normalizeCompany(input.agency) : '';
  const agencyKey = agencyKeyRaw && agencyKeyRaw !== key ? agencyKeyRaw : '';
  const candidates = keyMatches(repo, key, agencyKey);
  if (candidates.length) {
    if (!input.role) return candidates[0];
    const scored = candidates
      .map((a) => ({ a, score: a.role ? roleSimilarity(a.role, input.role!) : 0.5 }))
      .sort((p, q) => q.score - p.score);
    // A clearly different role at the same company is a separate application.
    return scored[0].score >= 0.3 ? scored[0].a : null;
  }

  const domain = input.email.sender_domain;
  if (domain && !GENERIC_DOMAINS.has(domain)) {
    const ids = repo.applicationIdsForSenderDomain(domain);
    if (ids.length === 1) return repo.getApplication(ids[0]) ?? null;
  }
  return null;
}

export type Resolution =
  | { kind: 'matched'; app: ApplicationRow }
  | { kind: 'new' }
  | { kind: 'ambiguous'; candidates: ApplicationRow[] };

const RECENT_DAYS = 45;
const MAX_CANDIDATES = 12;

/** True when one company name's words are all contained in the other's ("bbva" vs "bbva mexico"). */
function keysOverlap(a: string, b: string): boolean {
  const x = a.split(' ').filter(Boolean);
  const y = b.split(' ').filter(Boolean);
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return short.length > 0 && short.some((t) => t.length >= 3) && short.every((t) => long.includes(t));
}

/**
 * Decides which application an email belongs to without the AI when the evidence is clear (same thread,
 * unambiguous company, company domain), and returns candidates for the AI to choose from when it isn't.
 */
export function resolveMatch(
  repo: Repo,
  input: {
    email: Pick<EmailRow, 'id' | 'conversation_id' | 'sender_domain' | 'received_at'>;
    company: string | null;
    agency?: string | null;
    role: string | null;
  },
): Resolution {
  const byConversation = repo.applicationIdForConversation(input.email.conversation_id, input.email.id);
  if (byConversation) {
    const app = repo.getApplication(byConversation);
    if (app) return { kind: 'matched', app };
  }

  const key = input.company ? normalizeCompany(input.company) : '';
  const agencyKeyRaw = input.agency ? normalizeCompany(input.agency) : '';
  // An agency that normalizes to the company itself carries no extra signal.
  const agencyKey = agencyKeyRaw && agencyKeyRaw !== key ? agencyKeyRaw : '';
  const domain = input.email.sender_domain;
  const domainApps =
    domain && !GENERIC_DOMAINS.has(domain)
      ? repo.applicationIdsForSenderDomain(domain).flatMap((id) => repo.getApplication(id) ?? [])
      : [];
  const rank = (apps: ApplicationRow[]) =>
    [...apps].sort((a, b) => b.last_update_at.localeCompare(a.last_update_at)).slice(0, MAX_CANDIDATES);

  if (key) {
    const exact = keyMatches(repo, key, agencyKey);
    if (exact.length) {
      const scored = exact
        .map((app) => ({ app, score: input.role && app.role ? roleSimilarity(app.role, input.role) : input.role ? 0 : 1 }))
        .sort((p, q) => q.score - p.score);
      const compatible = scored.filter((s) => s.score >= 0.3);
      if (exact.length === 1 && (compatible.length === 1 || !input.role || !exact[0].role)) return { kind: 'matched', app: exact[0] };
      if (compatible.length === 1 && input.role) return { kind: 'matched', app: compatible[0].app };
      return { kind: 'ambiguous', candidates: rank(exact) };
    }
    const fuzzy = repo.listApplications().filter((a) => keysOverlap(a.company_key, key));
    if (fuzzy.length) return { kind: 'ambiguous', candidates: rank(fuzzy) };
    if (domainApps.length === 1) return { kind: 'matched', app: domainApps[0] };
    return { kind: 'new' };
  }

  // No company in the email: an agency still bridges to the application created under its name.
  if (agencyKey) {
    const bridged = keyMatches(repo, '', agencyKey);
    if (bridged.length === 1) return { kind: 'matched', app: bridged[0] };
    if (bridged.length > 1) return { kind: 'ambiguous', candidates: rank(bridged) };
  }
  // Otherwise use the sender domain, or let the AI pick among recent applications.
  if (domainApps.length === 1) return { kind: 'matched', app: domainApps[0] };
  const cutoff = new Date(Date.parse(input.email.received_at) - RECENT_DAYS * 86_400_000).toISOString();
  const recent = repo.listApplications().filter((a) => a.last_update_at >= cutoff);
  const pool = rank([...domainApps, ...recent.filter((a) => !domainApps.some((d) => d.id === a.id))]);
  return pool.length ? { kind: 'ambiguous', candidates: pool } : { kind: 'new' };
}

const SUBJECT_PREFIX = /^\s*(re|fwd?|fw|reminder|recordatorio|rv)\s*[:\-–]\s*/i;

/** Key that makes repeated reminders collapse: same sender domain, same subject (minus Re:/Reminder -), same status. */
export function eventKey(domain: string, subject: string, status: string): string {
  let s = subject;
  for (let prev = ''; prev !== s; ) {
    prev = s;
    s = s.replace(SUBJECT_PREFIX, '');
  }
  return `${domain}|${s.toLowerCase().replace(/\s+/g, ' ').trim()}|${status}`;
}

export interface UpdateInput extends MatchInput {
  email: Pick<EmailRow, 'id' | 'conversation_id' | 'sender_domain' | 'received_at' | 'subject' | 'from_name' | 'from_addr'>;
  location: string | null;
  status: EmailStatus;
  summary: string;
  /** Interview/assessment date-time extracted from the email, if any. */
  scheduledAt?: string | null;
  /** Person who signed the email, and their job title, if the AI extracted them. */
  signerName?: string | null;
  signerTitle?: string | null;
  applicationId?: number | null;
  /** Skip matching and create a new application (the AI decided none of the candidates fit). */
  forceNew?: boolean;
}

/** Creates or updates the application for an email and records a timeline event. */
export function applyUpdate(repo: Repo, input: UpdateInput): { applicationId: number; created: boolean } {
  return repo.transaction(() => {
    const date = input.email.received_at;
    const existing = input.applicationId
      ? repo.getApplication(input.applicationId) ?? null
      : input.forceNew
        ? null
        : findApplication(repo, input);
    const clientKey = normalizeCompany(input.company);
    const agencyRaw = input.agency?.trim() || null;
    // An agency that is just the company itself carries no information.
    const agency = agencyRaw && normalizeCompany(agencyRaw) !== clientKey ? agencyRaw : null;
    const signer = { name: input.signerName, title: input.signerTitle };
    const key = eventKey(input.email.sender_domain, input.email.subject, input.status);
    if (existing) {
      const duplicate = repo.findEventByKey(existing.id, key);
      if (duplicate && duplicate.email_id !== input.email.id) {
        // A repeat (e.g. a reminder): count it on the original event without touching status or the no-response clock.
        repo.bumpEvent(duplicate.id, date);
        recordEmailContacts(repo, existing.id, input.email, signer);
        return { applicationId: existing.id, created: false };
      }
    }
    // Automated screening (one-way video, profile builder...) is shown as a tag; the application's status stays where it was.
    const screening = input.status === 'screening';
    const progress: ProgressStatus = input.status === 'screening' ? 'applied' : input.status;
    let app: ApplicationRow;
    if (!existing) {
      app = repo.createApplication({
        company: input.company.trim(),
        company_key: clientKey,
        agency,
        role: input.role?.trim() || null,
        location: input.location?.trim() || null,
        status: progress,
        applied_at: date,
        last_update_at: date,
        created_from: 'email',
      });
    } else {
      // Client reveal: the application was created under the agency's name and this email names the end client.
      // The company is promoted and the agency recorded — unless the user already edited either away.
      let promotion: Partial<Pick<ApplicationRow, 'company' | 'company_key' | 'agency'>> = {};
      if (agency) {
        const agencyKey = normalizeCompany(agency);
        const appAgencyKey = existing.agency ? normalizeCompany(existing.agency) : '';
        const createdUnderAgency = existing.company_key === agencyKey;
        const agencyIntact = !existing.agency || appAgencyKey === agencyKey;
        if (createdUnderAgency && agencyIntact && existing.company_key !== clientKey) {
          promotion = { company: input.company.trim(), company_key: clientKey, agency };
        } else if (!existing.agency && existing.company_key !== agencyKey) {
          promotion = { agency };
        }
      }
      app = repo.updateApplication(existing.id, {
        status: nextStatus(existing, progress, date),
        role: existing.role ?? (input.role?.trim() || null),
        location: existing.location ?? (input.location?.trim() || null),
        applied_at: date < existing.applied_at ? date : existing.applied_at,
        last_update_at: date > existing.last_update_at ? date : existing.last_update_at,
        ...promotion,
      })!;
    }
    if (screening) app = repo.updateApplication(app.id, { automated_screening: 1 })!;
    recordEmailContacts(repo, app.id, input.email, signer);
    repo.addEvent({
      application_id: app.id,
      email_id: input.email.id,
      status: input.status,
      date,
      summary: input.summary,
      dedupe_key: key,
      scheduled_at: input.scheduledAt ?? null,
    });
    return { applicationId: app.id, created: !existing };
  });
}

/** Folds `sourceId` into `targetId`: moves its emails and timeline, keeps the earliest/latest dates and the more advanced status. */
export function mergeApplications(repo: Repo, sourceId: number, targetId: number): ApplicationRow {
  return repo.transaction(() => {
    const source = repo.getApplication(sourceId);
    const target = repo.getApplication(targetId);
    if (!source || !target) throw new Error('Application not found');
    const status = target.status_locked
      ? target.status
      : source.last_update_at > target.last_update_at && !source.status_locked
        ? source.status
        : target.status;
    repo.moveApplicationData(sourceId, targetId);
    dedupeContacts(repo, targetId);
    return repo.updateApplication(targetId, {
      status,
      agency: target.agency ?? source.agency,
      role: target.role ?? source.role,
      location: target.location ?? source.location,
      notes: [target.notes, source.notes].filter(Boolean).join('\n\n'),
      automated_screening: source.automated_screening || target.automated_screening,
      applied_at: source.applied_at < target.applied_at ? source.applied_at : target.applied_at,
      last_update_at: source.last_update_at > target.last_update_at ? source.last_update_at : target.last_update_at,
    })!;
  });
}
