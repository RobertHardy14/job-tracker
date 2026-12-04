import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { backfillLinkedContacts } from './pipeline/contacts.ts';
import { senderDomain } from './pipeline/domains.ts';
import { DEFAULT_RULES } from './rules.ts';
import {
  DEFAULT_SETTINGS,
  type ApplicationListItem,
  type ApplicationRow,
  type ApplicationStatus,
  type ContactRow,
  type ContactSource,
  type EmailRow,
  type EmailStage,
  type EventRow,
  type MailMessage,
  type RuleRow,
  type RuleType,
  type Settings,
} from './types.ts';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS applications (
  id INTEGER PRIMARY KEY,
  company TEXT NOT NULL,
  company_key TEXT NOT NULL,
  role TEXT,
  location TEXT,
  status TEXT NOT NULL,
  applied_at TEXT NOT NULL,
  last_update_at TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  status_locked INTEGER NOT NULL DEFAULT 0,
  created_from TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  seen_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_app_company_key ON applications(company_key);

CREATE TABLE IF NOT EXISTS emails (
  id INTEGER PRIMARY KEY,
  graph_id TEXT NOT NULL,
  internet_message_id TEXT NOT NULL UNIQUE,
  conversation_id TEXT,
  folder TEXT NOT NULL,
  from_name TEXT NOT NULL,
  from_addr TEXT NOT NULL,
  sender_domain TEXT NOT NULL,
  subject TEXT NOT NULL,
  received_at TEXT NOT NULL,
  preview TEXT NOT NULL,
  body_text TEXT NOT NULL,
  stage TEXT NOT NULL,
  stage_reason TEXT,
  triage_json TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  application_id INTEGER REFERENCES applications(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_email_stage ON emails(stage);
CREATE INDEX IF NOT EXISTS idx_email_app ON emails(application_id);
CREATE INDEX IF NOT EXISTS idx_email_conv ON emails(conversation_id);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY,
  application_id INTEGER NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
  email_id INTEGER REFERENCES emails(id) ON DELETE SET NULL,
  status TEXT NOT NULL,
  date TEXT NOT NULL,
  summary TEXT NOT NULL,
  created_at TEXT,
  scheduled_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_event_app ON events(application_id);

CREATE TABLE IF NOT EXISTS refresh_runs (
  id INTEGER PRIMARY KEY,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL,
  counts_json TEXT NOT NULL DEFAULT '{}',
  error TEXT
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS rules (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  instruction TEXT NOT NULL,
  type TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  position INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS contacts (
  id INTEGER PRIMARY KEY,
  application_id INTEGER NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  email TEXT,
  role TEXT,
  source TEXT NOT NULL DEFAULT 'manual',
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_contact_app ON contacts(application_id);
`;

export const MAX_ATTEMPTS = 3;
const FINAL_STAGES: EmailStage[] = ['prefiltered', 'screened_out', 'done', 'ignored', 'review'];

export type NewApplication = Omit<ApplicationRow, 'id' | 'agency' | 'notes' | 'status_locked' | 'automated_screening' | 'created_at' | 'seen_at'> & {
  agency?: string | null;
  notes?: string;
};

export class Repo {
  readonly db: DatabaseSync;

  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    this.db.exec(SCHEMA);
    this.migrate();
    this.seedRules();
    // One-time backfill: contacts for emails linked before the contacts feature existed.
    if (!this.hasMarker('contactsBackfilled')) {
      this.transaction(() => {
        backfillLinkedContacts(this);
        this.setMarker('contactsBackfilled');
      });
    }
  }

  private hasMarker(key: string): boolean {
    return !!this.get('SELECT 1 FROM settings WHERE key = ?', key);
  }

  private setMarker(key: string) {
    // Values in the settings table are JSON; getSettings parses every row.
    this.run('INSERT OR IGNORE INTO settings(key, value) VALUES (?, ?)', key, 'true');
  }

  private addColumn(table: string, column: string, definition: string): boolean {
    const cols = this.all<{ name: string }>(`PRAGMA table_info(${table})`);
    if (cols.some((c) => c.name === column)) return false;
    this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    return true;
  }

  private migrate() {
    this.addColumn('events', 'count', 'INTEGER NOT NULL DEFAULT 1');
    this.addColumn('events', 'dedupe_key', 'TEXT');
    this.addColumn('events', 'created_at', 'TEXT');
    this.addColumn('events', 'scheduled_at', 'TEXT');
    this.addColumn('applications', 'automated_screening', 'INTEGER NOT NULL DEFAULT 0');
    this.addColumn('applications', 'agency', 'TEXT');
    // Existing applications were all "seen" already; NULL seen_at would flag them as new forever.
    if (this.addColumn('applications', 'seen_at', 'TEXT')) this.run('UPDATE applications SET seen_at = created_at');
    // Automated screening used to be a status; it is now a tag, and the application goes back to Applied.
    this.run("UPDATE applications SET status = 'applied', automated_screening = 1 WHERE status = 'screening'");
  }

  private seedRules() {
    if (this.get('SELECT 1 FROM settings WHERE key = ?', 'rulesSeeded')) return;
    this.transaction(() => {
      DEFAULT_RULES.forEach((r, i) => this.createRule({ ...r, position: i }));
      this.run('INSERT INTO settings(key, value) VALUES (?, ?)', 'rulesSeeded', 'true');
    });
  }

  // ---- rules
  listRules(): RuleRow[] {
    return this.all<RuleRow>('SELECT * FROM rules ORDER BY position, id');
  }

  enabledRules(): RuleRow[] {
    return this.all<RuleRow>('SELECT * FROM rules WHERE enabled = 1 ORDER BY position, id');
  }

  createRule(r: { name: string; instruction: string; type: RuleType; enabled?: boolean; position?: number }): RuleRow {
    const position = r.position ?? (this.get<{ m: number | null }>('SELECT MAX(position) AS m FROM rules')?.m ?? -1) + 1;
    const res = this.run(
      'INSERT INTO rules (name, instruction, type, enabled, position) VALUES (?, ?, ?, ?, ?)',
      r.name,
      r.instruction,
      r.type,
      r.enabled === false ? 0 : 1,
      position,
    );
    return this.get<RuleRow>('SELECT * FROM rules WHERE id = ?', Number(res.lastInsertRowid))!;
  }

  updateRule(id: number, patch: Partial<Pick<RuleRow, 'name' | 'instruction' | 'type' | 'enabled'>>): RuleRow | undefined {
    const entries = Object.entries(patch).filter(([, v]) => v !== undefined);
    if (entries.length) {
      this.run(
        `UPDATE rules SET ${entries.map(([k]) => `${k} = ?`).join(', ')} WHERE id = ?`,
        ...entries.map(([, v]) => v as SQLInputValue),
        id,
      );
    }
    return this.get<RuleRow>('SELECT * FROM rules WHERE id = ?', id);
  }

  deleteRule(id: number) {
    this.run('DELETE FROM rules WHERE id = ?', id);
  }

  private all<T>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...params) as T[];
  }

  private get<T>(sql: string, ...params: SQLInputValue[]): T | undefined {
    return this.db.prepare(sql).get(...params) as T | undefined;
  }

  private run(sql: string, ...params: SQLInputValue[]) {
    return this.db.prepare(sql).run(...params);
  }

  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  // ---- settings
  getSettings(): Settings {
    const rows = this.all<{ key: string; value: string }>('SELECT key, value FROM settings');
    const stored = Object.fromEntries(rows.map((r) => [r.key, JSON.parse(r.value)]));
    return { ...DEFAULT_SETTINGS, ...stored };
  }

  updateSettings(patch: Partial<Settings>): Settings {
    const stmt = this.db.prepare(
      'INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    );
    for (const [key, value] of Object.entries(patch)) {
      if (value !== undefined) stmt.run(key, JSON.stringify(value));
    }
    return this.getSettings();
  }

  // ---- emails
  /** Inserts a new message or refreshes folder/graph id of a known one. Returns the row and whether it was new. */
  upsertEmail(m: MailMessage): { row: EmailRow; isNew: boolean } {
    const existing = this.get<EmailRow>('SELECT * FROM emails WHERE internet_message_id = ?', m.internetMessageId);
    if (existing) {
      if (existing.folder !== m.folder || existing.graph_id !== m.graphId) {
        this.run('UPDATE emails SET folder = ?, graph_id = ? WHERE id = ?', m.folder, m.graphId, existing.id);
      }
      return { row: { ...existing, folder: m.folder, graph_id: m.graphId }, isNew: false };
    }
    const res = this.run(
      `INSERT INTO emails (graph_id, internet_message_id, conversation_id, folder, from_name, from_addr, sender_domain,
        subject, received_at, preview, body_text, stage)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'new')`,
      m.graphId,
      m.internetMessageId,
      m.conversationId,
      m.folder,
      m.fromName,
      m.fromAddr,
      senderDomain(m.fromAddr),
      m.subject,
      m.receivedAt,
      m.preview,
      m.bodyText,
    );
    return { row: this.getEmail(Number(res.lastInsertRowid))!, isNew: true };
  }

  getEmail(id: number): EmailRow | undefined {
    return this.get<EmailRow>('SELECT * FROM emails WHERE id = ?', id);
  }

  emailsByStage(stages: EmailStage[]): EmailRow[] {
    const marks = stages.map(() => '?').join(',');
    return this.all<EmailRow>(
      `SELECT * FROM emails WHERE stage IN (${marks}) AND attempts < ? ORDER BY received_at ASC`,
      ...stages,
      MAX_ATTEMPTS,
    );
  }

  listEmails(stages: EmailStage[], limit = 500): EmailRow[] {
    const marks = stages.map(() => '?').join(',');
    return this.all<EmailRow>(
      `SELECT * FROM emails WHERE stage IN (${marks}) ORDER BY received_at DESC LIMIT ?`,
      ...stages,
      limit,
    );
  }

  setEmailStage(
    id: number,
    stage: EmailStage,
    opts: { reason?: string | null; triage?: unknown; applicationId?: number | null; incrementAttempts?: boolean } = {},
  ) {
    const sets = ['stage = ?'];
    const params: SQLInputValue[] = [stage];
    if (opts.reason !== undefined) (sets.push('stage_reason = ?'), params.push(opts.reason));
    if (opts.triage !== undefined) (sets.push('triage_json = ?'), params.push(JSON.stringify(opts.triage)));
    if (opts.applicationId !== undefined) (sets.push('application_id = ?'), params.push(opts.applicationId));
    if (opts.incrementAttempts) sets.push('attempts = attempts + 1');
    else if (FINAL_STAGES.includes(stage)) sets.push('attempts = 0');
    this.run(`UPDATE emails SET ${sets.join(', ')} WHERE id = ?`, ...params, id);
  }

  applicationIdForConversation(conversationId: string | null, excludeEmailId: number): number | null {
    if (!conversationId) return null;
    const row = this.get<{ application_id: number }>(
      `SELECT application_id FROM emails WHERE conversation_id = ? AND id != ? AND application_id IS NOT NULL
       ORDER BY received_at DESC LIMIT 1`,
      conversationId,
      excludeEmailId,
    );
    return row?.application_id ?? null;
  }

  applicationIdsForSenderDomain(domain: string): number[] {
    return this.all<{ application_id: number }>(
      'SELECT DISTINCT application_id FROM emails WHERE sender_domain = ? AND application_id IS NOT NULL',
      domain,
    ).map((r) => r.application_id);
  }

  emailsForApplication(applicationId: number): EmailRow[] {
    return this.all<EmailRow>('SELECT * FROM emails WHERE application_id = ? ORDER BY received_at DESC', applicationId);
  }

  senderDomainsWithFolders(): { sender_domain: string; in_junk: number; application_id: number | null }[] {
    return this.all(
      `SELECT sender_domain, MAX(folder = 'junk') AS in_junk, MAX(application_id) AS application_id
       FROM emails WHERE application_id IS NOT NULL GROUP BY sender_domain`,
    );
  }

  // ---- applications
  /** Applications with an "unseen" flag: 'new' when never opened, 'updated' when unseen events exist. */
  listApplications(): ApplicationListItem[] {
    return this.all<ApplicationListItem>(
      `SELECT a.*,
        CASE
          WHEN a.seen_at IS NULL THEN 'new'
          WHEN EXISTS (SELECT 1 FROM events e WHERE e.application_id = a.id AND e.created_at > a.seen_at) THEN 'updated'
        END AS unseen,
        (SELECT e.summary FROM events e WHERE e.application_id = a.id
            AND (a.seen_at IS NULL OR e.created_at > a.seen_at)
          ORDER BY e.date DESC, e.id DESC LIMIT 1) AS unseen_summary,
        (SELECT e.scheduled_at FROM events e WHERE e.application_id = a.id AND e.scheduled_at IS NOT NULL
          ORDER BY e.date DESC, e.id DESC LIMIT 1) AS interview_at
       FROM applications a ORDER BY a.last_update_at DESC`,
    );
  }

  getApplication(id: number): ApplicationRow | undefined {
    return this.get<ApplicationRow>('SELECT * FROM applications WHERE id = ?', id);
  }

  applicationsByCompanyKey(key: string): ApplicationRow[] {
    return this.all<ApplicationRow>('SELECT * FROM applications WHERE company_key = ? ORDER BY last_update_at DESC', key);
  }

  createApplication(a: NewApplication): ApplicationRow {
    const res = this.run(
      `INSERT INTO applications (company, company_key, agency, role, location, status, applied_at, last_update_at, notes, created_from, seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      a.company,
      a.company_key,
      a.agency ?? null,
      a.role,
      a.location,
      a.status,
      a.applied_at,
      a.last_update_at,
      a.notes ?? '',
      a.created_from,
      // Something you entered yourself is not "new" to you; email-created applications are.
      a.created_from === 'manual' ? new Date().toISOString() : null,
    );
    return this.getApplication(Number(res.lastInsertRowid))!;
  }

  updateApplication(id: number, patch: Partial<Omit<ApplicationRow, 'id'>>): ApplicationRow | undefined {
    const entries = Object.entries(patch).filter(([, v]) => v !== undefined);
    if (entries.length) {
      this.run(
        `UPDATE applications SET ${entries.map(([k]) => `${k} = ?`).join(', ')} WHERE id = ?`,
        ...entries.map(([, v]) => v as SQLInputValue),
        id,
      );
    }
    return this.getApplication(id);
  }

  deleteApplication(id: number) {
    this.run("UPDATE emails SET application_id = NULL, stage = 'review' WHERE application_id = ?", id);
    this.run('DELETE FROM applications WHERE id = ?', id);
  }

  /**
   * Flags applications that crossed the inactivity cutoff as no_response and records a timeline
   * event for each (so the move shows up in the history and flags the row as updated).
   * Silence counts from the latest activity: the last update OR the scheduled interview/assessment
   * itself — a future scheduled interview means the process is alive by definition.
   */
  markNoResponse(groups: { statuses: ApplicationStatus[]; cutoffIso: string; days: number }[]): number {
    return this.transaction(() => {
      const now = new Date().toISOString();
      let marked = 0;
      for (const { statuses, cutoffIso, days } of groups) {
        const marks = statuses.map(() => '?').join(',');
        const stale = this.all<Pick<ApplicationRow, 'id' | 'last_update_at'> & { latest_sched: string | null }>(
          `SELECT a.id, a.last_update_at,
             (SELECT MAX(e.scheduled_at) FROM events e WHERE e.application_id = a.id) AS latest_sched
           FROM applications a
           WHERE a.status IN (${marks}) AND a.status_locked = 0 AND a.last_update_at < ?`,
          ...statuses,
          cutoffIso,
        ).filter((a) => {
          const ref = a.latest_sched && a.latest_sched > a.last_update_at ? a.latest_sched : a.last_update_at;
          return ref < cutoffIso;
        });
        for (const app of stale) {
          this.run("UPDATE applications SET status = 'no_response' WHERE id = ?", app.id);
          // Keyed on the last real update so a re-engagement can produce the event again later.
          const key = `auto|no_response|${app.last_update_at}`;
          if (this.findEventByKey(app.id, key)) continue;
          this.addEvent({
            application_id: app.id,
            email_id: null,
            status: 'no_response',
            date: now,
            summary: `No response after ${days} days without an update`,
            dedupe_key: key,
          });
        }
        marked += stale.length;
      }
      return marked;
    });
  }

  /** Clears the unseen indicator; called when the application is opened in the UI. */
  markSeen(id: number, at?: string) {
    this.run('UPDATE applications SET seen_at = ? WHERE id = ?', at ?? new Date().toISOString(), id);
  }

  // ---- events
  /** dedupe_key → original created_at, saved before re-evaluation deletes events so rebuilt ones don't look new. */
  private preservedEventTimes = new Map<string, string>();

  addEvent(
    e: Omit<EventRow, 'id' | 'count' | 'dedupe_key' | 'created_at' | 'scheduled_at'> & {
      dedupe_key?: string | null;
      created_at?: string;
      scheduled_at?: string | null;
    },
  ) {
    const preserved = e.dedupe_key ? this.preservedEventTimes.get(e.dedupe_key) : undefined;
    if (e.dedupe_key) this.preservedEventTimes.delete(e.dedupe_key);
    this.run(
      'INSERT INTO events (application_id, email_id, status, date, summary, dedupe_key, created_at, scheduled_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      e.application_id,
      e.email_id,
      e.status,
      e.date,
      e.summary,
      e.dedupe_key ?? null,
      e.created_at ?? preserved ?? new Date().toISOString(),
      e.scheduled_at ?? null,
    );
  }

  findEventByKey(applicationId: number, key: string): EventRow | undefined {
    return this.get<EventRow>('SELECT * FROM events WHERE application_id = ? AND dedupe_key = ? LIMIT 1', applicationId, key);
  }

  /** Records one more near-identical email (e.g. a reminder) on an existing event. */
  bumpEvent(id: number, dateIso: string) {
    this.run('UPDATE events SET count = count + 1, date = MAX(date, ?) WHERE id = ?', dateIso, id);
  }

  // ---- re-evaluation and merging
  /** Emails whose AI result should be redone: one application's emails, or everything the AI has read in full. */
  emailsForReevaluate(applicationId?: number): EmailRow[] {
    return applicationId
      ? this.all<EmailRow>("SELECT * FROM emails WHERE application_id = ? AND stage = 'done' ORDER BY received_at ASC", applicationId)
      : this.all<EmailRow>("SELECT * FROM emails WHERE stage IN ('done', 'review', 'ignored') ORDER BY received_at ASC");
  }

  /** Unlinks emails from their applications, drops the events they produced and queues them for the AI again. */
  detachEmails(ids: number[]) {
    if (!ids.length) return;
    const marks = ids.map(() => '?').join(',');
    // Events rebuilt identically (same dedupe key) keep their original created_at instead of looking new.
    this.preservedEventTimes.clear();
    for (const r of this.all<{ dedupe_key: string; created_at: string }>(
      `SELECT dedupe_key, MIN(created_at) AS created_at FROM events WHERE email_id IN (${marks}) AND dedupe_key IS NOT NULL AND created_at IS NOT NULL GROUP BY dedupe_key`,
      ...ids,
    )) {
      this.preservedEventTimes.set(r.dedupe_key, r.created_at);
    }
    this.run(`DELETE FROM events WHERE email_id IN (${marks})`, ...ids);
    this.run(`UPDATE emails SET application_id = NULL, stage = 'relevant', stage_reason = NULL, attempts = 0 WHERE id IN (${marks})`, ...ids);
  }

  /** Removes email-created applications that lost all their emails, unless you edited them. */
  deleteEmptyApplications(ids: number[]) {
    for (const id of ids) {
      this.run(
        `DELETE FROM applications WHERE id = ? AND created_from = 'email' AND notes = '' AND status_locked = 0
         AND NOT EXISTS (SELECT 1 FROM events WHERE application_id = ?)
         AND NOT EXISTS (SELECT 1 FROM emails WHERE application_id = ?)
         AND NOT EXISTS (SELECT 1 FROM contacts WHERE application_id = ? AND source = 'manual')`,
        id,
        id,
        id,
        id,
      );
    }
  }

  /** Puts surviving, unlocked applications back at the start so replayed emails rebuild their status from scratch. */
  resetApplicationStatuses(ids: number[]) {
    for (const id of ids) {
      this.run("UPDATE applications SET status = 'applied', last_update_at = applied_at WHERE id = ? AND status_locked = 0", id);
      this.run('UPDATE applications SET automated_screening = 0 WHERE id = ?', id);
    }
  }

  moveApplicationData(fromId: number, toId: number) {
    this.run('UPDATE emails SET application_id = ? WHERE application_id = ?', toId, fromId);
    this.run('UPDATE events SET application_id = ? WHERE application_id = ?', toId, fromId);
    this.run('UPDATE contacts SET application_id = ? WHERE application_id = ?', toId, fromId);
    this.run('DELETE FROM applications WHERE id = ?', fromId);
  }

  // ---- contacts
  contactsForApplication(applicationId: number): ContactRow[] {
    return this.all<ContactRow>('SELECT * FROM contacts WHERE application_id = ? ORDER BY created_at ASC, id ASC', applicationId);
  }

  getContact(id: number): ContactRow | undefined {
    return this.get<ContactRow>('SELECT * FROM contacts WHERE id = ?', id);
  }

  addContact(c: {
    application_id: number;
    name: string;
    email?: string | null;
    role?: string | null;
    source?: ContactSource;
    notes?: string;
  }): ContactRow {
    const res = this.run(
      'INSERT INTO contacts (application_id, name, email, role, source, notes) VALUES (?, ?, ?, ?, ?, ?)',
      c.application_id,
      c.name,
      c.email ?? null,
      c.role ?? null,
      c.source ?? 'manual',
      c.notes ?? '',
    );
    return this.getContact(Number(res.lastInsertRowid))!;
  }

  updateContact(id: number, patch: Partial<Pick<ContactRow, 'name' | 'email' | 'role' | 'notes'>>): ContactRow | undefined {
    const entries = Object.entries(patch).filter(([, v]) => v !== undefined);
    if (entries.length) {
      this.run(
        `UPDATE contacts SET ${entries.map(([k]) => `${k} = ?`).join(', ')} WHERE id = ?`,
        ...entries.map(([, v]) => v as SQLInputValue),
        id,
      );
    }
    return this.getContact(id);
  }

  deleteContact(id: number) {
    this.run('DELETE FROM contacts WHERE id = ?', id);
  }

  /** Emails already linked to an application, oldest first (used to backfill contacts for pre-contacts data). */
  linkedEmails(): EmailRow[] {
    return this.all<EmailRow>('SELECT * FROM emails WHERE application_id IS NOT NULL ORDER BY received_at ASC');
  }

  eventsForApplication(applicationId: number): EventRow[] {
    return this.all<EventRow>('SELECT * FROM events WHERE application_id = ? ORDER BY date DESC, id DESC', applicationId);
  }

  // ---- refresh runs
  startRun(): number {
    return Number(
      this.run("INSERT INTO refresh_runs (started_at, status) VALUES (?, 'running')", new Date().toISOString())
        .lastInsertRowid,
    );
  }

  finishRun(id: number, status: 'success' | 'partial' | 'failed', counts: object, error: string | null) {
    this.run(
      'UPDATE refresh_runs SET finished_at = ?, status = ?, counts_json = ?, error = ? WHERE id = ?',
      new Date().toISOString(),
      status,
      JSON.stringify(counts),
      error,
      id,
    );
  }

  /** Marks runs left 'running' by a crashed/stopped server as failed. */
  failStaleRuns() {
    this.run("UPDATE refresh_runs SET status = 'failed', error = 'Interrupted' WHERE status = 'running'");
  }

  lastRun(): { id: number; started_at: string; finished_at: string | null; status: string; counts_json: string; error: string | null } | undefined {
    return this.get('SELECT * FROM refresh_runs ORDER BY id DESC LIMIT 1');
  }

  lastSuccessfulRunAt(): string | null {
    return (
      this.get<{ finished_at: string }>(
        "SELECT finished_at FROM refresh_runs WHERE status IN ('success', 'partial') ORDER BY id DESC LIMIT 1",
      )?.finished_at ?? null
    );
  }

  statusCounts(): Record<ApplicationStatus, number> {
    const rows = this.all<{ status: ApplicationStatus; n: number }>(
      'SELECT status, COUNT(*) AS n FROM applications GROUP BY status',
    );
    return Object.fromEntries(rows.map((r) => [r.status, r.n])) as Record<ApplicationStatus, number>;
  }

  stageCounts(): Record<string, number> {
    const rows = this.all<{ stage: string; n: number }>('SELECT stage, COUNT(*) AS n FROM emails GROUP BY stage');
    return Object.fromEntries(rows.map((r) => [r.stage, r.n]));
  }
}
