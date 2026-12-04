import type { Repo } from '../db.ts';
import type { ContactRow, EmailRow, ExtractResult } from '../types.ts';
import { ATS_DOMAINS } from './domains.ts';

/** Local parts that are automated senders or team aliases, not a person worth remembering. */
const IMPERSONAL_LOCAL = /^(no[-_.]?reply|do[-_.]?not[-_.]?reply|donotreply|mailer[-_.]?daemon|postmaster|notifications?|alerts?|newsletter|marketing|hello|hi|info|contact|jobs|careers?|empleo|talent|recruiting|recruitment|hiring|hr|rh|rrhh)([.-]|@)/i;

function localPart(addr: string): string {
  const at = addr.indexOf('@');
  return at === -1 ? addr : addr.slice(0, at + 1);
}

function domainOf(addr: string): string {
  const at = addr.lastIndexOf('@');
  return at === -1 ? '' : addr.slice(at + 1).toLowerCase();
}

/** True when the address looks like an actual person rather than an automated sender or team alias. */
export function isPersonalSender(addr: string): boolean {
  if (!addr.includes('@')) return false;
  if (IMPERSONAL_LOCAL.test(localPart(addr.toLowerCase()))) return false;
  return !ATS_DOMAINS.includes(domainOf(addr));
}

/** Case/accent-insensitive folding for comparing person names. */
export function normalizePersonName(name: string): string {
  return name
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** Records the email's sender as a contact of the application when it looks like a person. Idempotent per address. */
function upsertSenderContact(repo: Repo, applicationId: number, email: Pick<EmailRow, 'from_name' | 'from_addr'>): ContactRow | null {
  if (!isPersonalSender(email.from_addr)) return null;
  const addr = email.from_addr.toLowerCase();
  const existing = repo.contactsForApplication(applicationId).find((c) => c.email?.toLowerCase() === addr);
  if (existing) return existing;
  return repo.addContact({
    application_id: applicationId,
    name: email.from_name.trim() || email.from_addr,
    email: email.from_addr,
    source: 'sender',
  });
}

/**
 * Records the person who signed the email. When they are the sender, enriches the sender's contact instead;
 * when the person is already known, only fills in a missing job title. Never creates duplicates by name.
 */
function upsertSignerContact(repo: Repo, applicationId: number, signerName: string, signerTitle: string | null, sender: ContactRow | null) {
  const norm = normalizePersonName(signerName);
  if (!norm) return;
  const title = signerTitle?.trim() || null;
  if (sender && normalizePersonName(sender.name) === norm) {
    if (title && !sender.role) repo.updateContact(sender.id, { role: title });
    return;
  }
  const existing = repo.contactsForApplication(applicationId).find((c) => normalizePersonName(c.name) === norm);
  if (existing) {
    if (title && !existing.role) repo.updateContact(existing.id, { role: title });
    return;
  }
  repo.addContact({ application_id: applicationId, name: signerName.trim(), role: title, source: 'signature' });
}

/** Records every contact an email carries: its human sender and the person who signed it (if the AI extracted one). */
export function recordEmailContacts(
  repo: Repo,
  applicationId: number,
  email: Pick<EmailRow, 'from_name' | 'from_addr'>,
  signer?: { name?: string | null; title?: string | null },
) {
  const sender = upsertSenderContact(repo, applicationId, email);
  if (signer?.name?.trim()) upsertSignerContact(repo, applicationId, signer.name, signer.title ?? null, sender);
}

/** Merges duplicate contacts (same address, or same name when one has no address) after two applications merge. */
export function dedupeContacts(repo: Repo, applicationId: number) {
  const contacts = repo.contactsForApplication(applicationId);
  const key = (c: ContactRow) => (c.email ? `e:${c.email.toLowerCase()}` : `n:${normalizePersonName(c.name)}`);
  const seen = new Map<string, ContactRow>();
  for (const c of contacts) {
    // A bare-name contact is absorbed by an emailed contact of the same person (e.g. signature + later direct email).
    const k = key(c);
    const nameKey = `n:${normalizePersonName(c.name)}`;
    const keeper = seen.get(k) ?? (c.email ? seen.get(nameKey) : undefined);
    if (!keeper) {
      seen.set(k, c);
      if (c.email) seen.set(nameKey, seen.get(nameKey) ?? c);
      continue;
    }
    repo.updateContact(keeper.id, {
      email: keeper.email ?? c.email,
      role: keeper.role ?? c.role,
      notes: [keeper.notes, c.notes].filter(Boolean).join('\n'),
    });
    repo.deleteContact(c.id);
    seen.set(k, keeper);
    seen.set(nameKey, keeper);
  }
}

/** One-time backfill: derives contacts from already-linked emails (senders + any signer the AI extracted). */
export function backfillLinkedContacts(repo: Repo) {
  for (const email of repo.linkedEmails()) {
    let signer: { name?: string | null; title?: string | null } | undefined;
    if (email.triage_json) {
      try {
        const triage = JSON.parse(email.triage_json) as Partial<ExtractResult>;
        signer = { name: triage.signer_name, title: triage.signer_title };
      } catch {
        // A malformed triage blob should not block the backfill.
      }
    }
    recordEmailContacts(repo, email.application_id!, email, signer);
  }
}
