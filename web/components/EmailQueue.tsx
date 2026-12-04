import { useState } from 'react';
import { api, type EmailStatus, type PublicEmail } from '../api.ts';
import { EMAIL_STATUS_OPTIONS, EVENT_LABEL, formatDate, useLoad } from '../util.ts';

const STAGE_LABEL: Record<string, string> = {
  prefiltered: 'Filtered by rule',
  screened_out: 'AI: not relevant',
  ignored: 'AI: not an application',
};

interface Props {
  kind: 'review' | 'ignored';
  version: number;
  onChanged: () => void;
}

export function EmailQueue({ kind, version, onChanged }: Props) {
  const { data, error, reload } = useLoad(kind === 'review' ? api.review : api.ignored, [kind, version]);
  const done = () => {
    reload();
    onChanged();
  };

  return (
    <section className="card">
      <p className="muted">
        {kind === 'review'
          ? 'Emails the AI was unsure about. Confirm the details to track them, or dismiss.'
          : 'Emails judged not to be about your applications (job alerts, spam, unrelated). If one is wrong, track it.'}
      </p>
      {error && <div className="banner error">{error}</div>}
      {data && !data.length && <div className="empty-state muted">Nothing here.</div>}
      <ul className="queue">
        {data?.map((e) => (kind === 'review' ? <ReviewItem key={e.id} email={e} onDone={done} /> : <IgnoredItem key={e.id} email={e} onDone={done} />))}
      </ul>
    </section>
  );
}

function EmailHeader({ email }: { email: PublicEmail }) {
  return (
    <div className="email-head">
      <div className="strong">{email.subject}</div>
      <div className="muted small">
        {email.from_name ? `${email.from_name} <${email.from_addr}>` : email.from_addr} · {formatDate(email.received_at)}
        {email.folder === 'junk' && <span className="badge junk">Junk</span>}
      </div>
    </div>
  );
}

function ReviewItem({ email, onDone }: { email: PublicEmail; onDone: () => void }) {
  const t = email.triage;
  const [company, setCompany] = useState(t?.company ?? '');
  const [role, setRole] = useState(t?.role ?? '');
  const [status, setStatus] = useState<EmailStatus>(t?.status ?? 'applied');
  const [applicationId, setApplicationId] = useState('');
  const [error, setError] = useState<string | null>(null);
  const { data: apps } = useLoad(api.applications, []);

  const pickApplication = (value: string) => {
    setApplicationId(value);
    const app = apps?.find((a) => a.id === Number(value));
    if (app) {
      setCompany(app.company);
      setRole(app.role ?? '');
    }
  };

  const act = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
      onDone();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  return (
    <li className="queue-item">
      <EmailHeader email={email} />
      <div className="small">
        {t?.summary && <div>{t.summary}</div>}
        <div className="muted">Why it's here: {email.stage_reason ?? 'unclear'}</div>
        {!t && <div className="muted">Preview: {email.preview.slice(0, 200)}</div>}
      </div>
      <div className="inline-form">
        <select value={applicationId} onChange={(e) => pickApplication(e.target.value)} title="Attach to an existing application">
          <option value="">New or auto-match</option>
          {apps?.map((a) => (
            <option key={a.id} value={a.id}>
              {a.company} — {a.role ?? 'role unknown'}
            </option>
          ))}
        </select>
        <input placeholder="Company" value={company} onChange={(e) => setCompany(e.target.value)} />
        <input placeholder="Role" value={role} onChange={(e) => setRole(e.target.value)} />
        <select value={status} onChange={(e) => setStatus(e.target.value as EmailStatus)}>
          {EMAIL_STATUS_OPTIONS.map((s) => (
            <option key={s} value={s}>
              {EVENT_LABEL[s]}
            </option>
          ))}
        </select>
        <button className="primary" disabled={!company.trim()} onClick={() =>
            act(() => api.confirmEmail(email.id, { company, role: role || null, status, applicationId: applicationId ? Number(applicationId) : null }))
          }>
          Track
        </button>
        <button onClick={() => act(() => api.dismissEmail(email.id))}>Dismiss</button>
      </div>
      {error && <div className="banner error">{error}</div>}
    </li>
  );
}

function IgnoredItem({ email, onDone }: { email: PublicEmail; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const track = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.trackEmail(email.id);
      onDone();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <li className="queue-item">
      <EmailHeader email={email} />
      <div className="small muted">
        {STAGE_LABEL[email.stage] ?? email.stage}
        {email.stage_reason ? ` — ${email.stage_reason}` : ''}
      </div>
      <div>
        <button onClick={track} disabled={busy}>
          {busy ? 'Asking AI…' : 'Actually track this'}
        </button>
      </div>
      {error && <div className="banner error">{error}</div>}
    </li>
  );
}
