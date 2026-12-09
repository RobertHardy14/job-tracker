import type {
  ApplicationListItem,
  ApplicationRow,
  ApplicationStatus,
  ContactRow,
  EmailRow,
  EmailStatus,
  EventRow,
  ExtractResult,
  RuleRow,
  RuleType,
  Settings,
} from '../server/types.ts';
import type { Progress } from '../server/pipeline/refresh.ts';
import type { AuthStatus } from '../server/mail/auth.ts';

export type { ApplicationListItem, ApplicationRow, ApplicationStatus, ContactRow, EmailStatus, Progress, Settings, AuthStatus, RuleRow, RuleType };

export type PublicEmail = Omit<EmailRow, 'body_text' | 'triage_json'> & { triage: ExtractResult | null };
export type ApplicationDetail = ApplicationRow & { events: EventRow[]; emails: PublicEmail[]; contacts: ContactRow[] };

export interface RefreshStatus {
  progress: Progress;
  lastRun: { status: string; finished_at: string | null; error: string | null } | null;
  lastSuccessAt: string | null;
}

export interface Health {
  auth: AuthStatus;
  codex: { found: boolean; loggedIn: boolean; path: string | null };
  llm: { provider: string; ready: boolean; detail: string };
}

export interface Stats {
  total: number;
  byStatus: Partial<Record<ApplicationStatus, number>>;
  responseRate: number;
  emails: Record<string, number>;
}

export interface SafeSender {
  domain: string;
  source: 'application' | 'ats';
  seenInJunk: boolean;
  added: boolean;
}

async function call<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api${url}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 204) return undefined as T;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `Request failed (${res.status})`);
  return data as T;
}

export const api = {
  health: () => call<Health>('GET', '/health'),
  refreshStatus: () => call<RefreshStatus>('GET', '/refresh/status'),
  startRefresh: () => call<Progress>('POST', '/refresh'),
  connect: () => call('POST', '/auth/connect'),
  disconnect: () => call('POST', '/auth/disconnect'),
  applications: () => call<ApplicationListItem[]>('GET', '/applications'),
  markSeen: (id: number) => call<ApplicationRow>('POST', `/applications/${id}/seen`),
  application: (id: number) => call<ApplicationDetail>('GET', `/applications/${id}`),
  createApplication: (a: { company: string; agency?: string | null; role?: string | null; location?: string | null; status: ApplicationStatus; notes?: string }) =>
    call<ApplicationRow>('POST', '/applications', a),
  updateApplication: (id: number, patch: Partial<Pick<ApplicationRow, 'company' | 'agency' | 'role' | 'location' | 'status' | 'notes'>> & { status_locked?: boolean }) =>
    call<ApplicationRow>('PATCH', `/applications/${id}`, patch),
  deleteApplication: (id: number) => call('DELETE', `/applications/${id}`),
  mergeApplication: (id: number, intoId: number) => call<ApplicationRow>('POST', `/applications/${id}/merge`, { intoId }),
  createContact: (applicationId: number, c: { name: string; email?: string | null; role?: string | null; notes?: string }) =>
    call<ContactRow>('POST', `/applications/${applicationId}/contacts`, c),
  updateContact: (id: number, patch: { name?: string; email?: string | null; role?: string | null; notes?: string }) =>
    call<ContactRow>('PATCH', `/contacts/${id}`, patch),
  deleteContact: (id: number) => call('DELETE', `/contacts/${id}`),
  rules: () => call<RuleRow[]>('GET', '/rules'),
  createRule: (r: { name: string; instruction: string; type: RuleType }) => call<RuleRow>('POST', '/rules', r),
  updateRule: (id: number, patch: { name?: string; instruction?: string; type?: RuleType; enabled?: boolean }) =>
    call<RuleRow>('PATCH', `/rules/${id}`, patch),
  deleteRule: (id: number) => call('DELETE', `/rules/${id}`),
  reevaluatePreview: (applicationId?: number) =>
    call<{ count: number }>('GET', `/reevaluate/preview${applicationId ? `?applicationId=${applicationId}` : ''}`),
  reevaluate: (applicationId?: number) => call<Progress>('POST', '/reevaluate', applicationId ? { applicationId } : {}),
  review: () => call<PublicEmail[]>('GET', '/review'),
  ignored: () => call<PublicEmail[]>('GET', '/ignored'),
  confirmEmail: (id: number, input: { company: string; role: string | null; status: EmailStatus; applicationId?: number | null }) =>
    call<{ applicationId: number }>('POST', `/emails/${id}/confirm`, input),
  dismissEmail: (id: number) => call('POST', `/emails/${id}/dismiss`),
  trackEmail: (id: number) => call<{ outcome: string }>('POST', `/emails/${id}/track`),
  stats: () => call<Stats>('GET', '/stats'),
  settings: () => call<Settings>('GET', '/settings'),
  updateSettings: (patch: Partial<Settings>) => call<Settings>('PATCH', '/settings', patch),
  safeSenders: () => call<SafeSender[]>('GET', '/safe-senders'),
};
