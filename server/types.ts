export const APPLICATION_STATUSES = [
  'applied',
  'acknowledged',
  'assessment',
  'interview',
  'offer',
  'rejected',
  'withdrawn',
  'no_response',
] as const;
export type ApplicationStatus = (typeof APPLICATION_STATUSES)[number];

export const EMAIL_STATUSES = ['applied', 'acknowledged', 'screening', 'assessment', 'interview', 'offer', 'rejected', 'withdrawn'] as const;

export const RULE_TYPES = ['status', 'linking', 'skip', 'reminders'] as const;
export type RuleType = (typeof RULE_TYPES)[number];

export interface RuleRow {
  id: number;
  name: string;
  instruction: string;
  type: RuleType;
  enabled: number;
  position: number;
}
export type EmailStatus = (typeof EMAIL_STATUSES)[number];

/** Timeline entries can also record automated screening, which is a tag on the application rather than a status. */
export type EventStatus = ApplicationStatus | 'screening';

export const CATEGORIES = ['application_update', 'job_alert', 'recruiter_outreach', 'marketing_spam', 'not_job_related'] as const;
export type Category = (typeof CATEGORIES)[number];

export type Folder = 'inbox' | 'junk';

export type EmailStage =
  | 'new'
  | 'prefiltered'
  | 'screened_out'
  | 'relevant'
  | 'done'
  | 'ignored'
  | 'review';

export interface MailMessage {
  graphId: string;
  internetMessageId: string;
  conversationId: string | null;
  folder: Folder;
  fromName: string;
  fromAddr: string;
  subject: string;
  receivedAt: string;
  preview: string;
  bodyText: string;
}

export interface EmailRow {
  id: number;
  graph_id: string;
  internet_message_id: string;
  conversation_id: string | null;
  folder: Folder;
  from_name: string;
  from_addr: string;
  sender_domain: string;
  subject: string;
  received_at: string;
  preview: string;
  body_text: string;
  stage: EmailStage;
  stage_reason: string | null;
  triage_json: string | null;
  attempts: number;
  application_id: number | null;
}

export interface ApplicationRow {
  id: number;
  company: string;
  company_key: string;
  /** Recruiting agency/consultancy intermediating the process, when distinct from the hiring company. */
  agency: string | null;
  role: string | null;
  location: string | null;
  status: ApplicationStatus;
  applied_at: string;
  last_update_at: string;
  notes: string;
  status_locked: number;
  /** 1 when an automated screening step (e.g. one-way video) was requested. */
  automated_screening: number;
  created_from: 'email' | 'manual';
  created_at: string;
  /** When the application was last opened in the UI; NULL means never seen. */
  seen_at: string | null;
}

export type ContactSource = 'manual' | 'sender' | 'signature';

/** A person involved in a hiring process: recruiter, coordinator, interviewer... */
export interface ContactRow {
  id: number;
  application_id: number;
  name: string;
  email: string | null;
  /** Freeform label: "Technical Recruiter", "Hiring manager"... */
  role: string | null;
  /** 'sender' = emailed the user directly; 'signature' = extracted from an email signature by the AI. */
  source: ContactSource;
  notes: string;
  created_at: string;
}

export type UnseenState = 'new' | 'updated' | null;

/** Application as returned to the list view, with its "unseen" flag resolved. */
export interface ApplicationListItem extends ApplicationRow {
  /** 'new' = never opened; 'updated' = has timeline events recorded after seen_at. */
  unseen: UnseenState;
  /** Summary of the newest unseen timeline event (for the badge tooltip). */
  unseen_summary: string | null;
  /** Scheduled interview/assessment time from the most recent event that has one, if any. */
  interview_at: string | null;
}

export interface EventRow {
  id: number;
  application_id: number;
  email_id: number | null;
  status: EventStatus;
  date: string;
  summary: string;
  /** How many near-identical emails (e.g. reminders) this event stands for. */
  count: number;
  dedupe_key: string | null;
  /** When the event entered the tracker (email events can carry an old `date`). NULL for pre-migration rows. */
  created_at: string | null;
  /** Interview/assessment date-time mentioned in the email, if any. */
  scheduled_at: string | null;
}

export interface ExtractResult {
  id: string;
  category: Category;
  company: string | null;
  /** Recruiting agency/consultancy hiring on behalf of the company, if the email indicates one. */
  agency?: string | null;
  role: string | null;
  location: string | null;
  status: EmailStatus | null;
  confidence: number;
  summary: string;
  /** Names of rulebook rules that changed the answer. */
  appliedRules?: string[];
  /** Name of the "skip" rule this email asks the user to do something about, if any. */
  skipRule?: string | null;
  /** Scheduled interview/assessment date-time (ISO 8601) mentioned in the email, if any. */
  interview_at?: string | null;
  /** Person who signed the email or is presented as the personal contact, if any. */
  signer_name?: string | null;
  /** That person's job title, if stated. */
  signer_title?: string | null;
}

export interface Settings {
  lookbackDays: number;
  /** Days of silence before an applied/acknowledged application is flagged no_response. */
  noResponseDays: number;
  /** Days of silence before an assessment/interview application is flagged no_response (rounds naturally take weeks). */
  noResponseInProcessDays: number;
  extraDropPatterns: string[];
  extraKeepPatterns: string[];
  watermarks: Partial<Record<Folder, string>>;
  safeSendersAdded: string[];
}

export const DEFAULT_SETTINGS: Settings = {
  lookbackDays: 30,
  noResponseDays: 15,
  noResponseInProcessDays: 30,
  extraDropPatterns: [],
  extraKeepPatterns: [],
  watermarks: {},
  safeSendersAdded: [],
};
