import { useEffect, useState } from 'react';
import { api, type ApplicationStatus, type ContactRow } from '../api.ts';
import { STATUS_LABEL, STATUS_ORDER, formatDate, formatDateTime, useLoad } from '../util.ts';
import { ScreeningTag, StatusBadge } from './TrackerTab.tsx';

interface Props {
  id: number;
  onClose: () => void;
  onChanged: () => void;
  onJobStarted: () => void;
}

export function ApplicationDrawer({ id, onClose, onChanged, onJobStarted }: Props) {
  const { data: app, error, reload } = useLoad(() => api.application(id), [id]);
  const { data: allApps } = useLoad(api.applications, [id]);
  const [draft, setDraft] = useState({ company: '', agency: '', role: '', location: '', notes: '' });
  const [saveError, setSaveError] = useState<string | null>(null);
  const [mergeInto, setMergeInto] = useState('');
  // Timeline events that arrived since you last opened this application stay highlighted while the drawer is open.
  const [seenMarked, setSeenMarked] = useState(false);
  const [newEventIds, setNewEventIds] = useState<ReadonlySet<number>>(new Set());

  useEffect(() => {
    setSeenMarked(false);
    setNewEventIds(new Set());
  }, [id]);

  useEffect(() => {
    if (!app || app.id !== id || seenMarked) return;
    setSeenMarked(true);
    const prevSeen = app.seen_at;
    setNewEventIds(new Set(app.events.filter((ev) => ev.created_at && (!prevSeen || ev.created_at > prevSeen)).map((ev) => ev.id)));
    api.markSeen(id).then(onChanged).catch(() => {});
  }, [app, seenMarked, id, onChanged]);

  useEffect(() => {
    if (app) setDraft({ company: app.company, agency: app.agency ?? '', role: app.role ?? '', location: app.location ?? '', notes: app.notes });
  }, [app]);

  const save = async (patch: Parameters<typeof api.updateApplication>[1]) => {
    setSaveError(null);
    try {
      await api.updateApplication(id, patch);
      reload();
      onChanged();
    } catch (e) {
      setSaveError((e as Error).message);
    }
  };

  const remove = async () => {
    if (!confirm('Delete this application? Its emails will move to Review.')) return;
    await api.deleteApplication(id);
    onChanged();
    onClose();
  };

  const merge = async () => {
    const target = allApps?.find((a) => a.id === Number(mergeInto));
    if (!target || !confirm(`Merge "${app?.company}" into "${target.company}"? Its emails and timeline move there and this application is removed.`)) return;
    setSaveError(null);
    try {
      await api.mergeApplication(id, target.id);
      onChanged();
      onClose();
    } catch (e) {
      setSaveError((e as Error).message);
    }
  };

  const reevaluate = async () => {
    setSaveError(null);
    try {
      const { count } = await api.reevaluatePreview(id);
      if (!count) return setSaveError('This application has no emails to re-evaluate.');
      if (!confirm(`Re-read ${count} email${count === 1 ? '' : 's'} with the AI using your current rules? The timeline is rebuilt; your notes and locked status are kept.`)) return;
      await api.reevaluate(id);
      onJobStarted();
      onClose();
    } catch (e) {
      setSaveError((e as Error).message);
    }
  };

  // Newest scheduled interview/assessment across the timeline (events come sorted newest first).
  const interviewAt = app?.events.find((e) => e.scheduled_at)?.scheduled_at ?? null;
  const skipRule = app?.emails.find((e) => e.triage?.skipRule)?.triage?.skipRule ?? null;
  const canDecline = !!skipRule && !['withdrawn', 'rejected', 'offer'].includes(app?.status ?? '');

  const dirty =
    !!app &&
    (draft.company !== app.company ||
      draft.agency !== (app.agency ?? '') ||
      draft.role !== (app.role ?? '') ||
      draft.location !== (app.location ?? '') ||
      draft.notes !== app.notes);

  return (
    <div className="overlay" onClick={onClose}>
      <aside className="drawer" onClick={(e) => e.stopPropagation()}>
        <button className="close" onClick={onClose} aria-label="Close">
          ×
        </button>
        {error && <div className="banner error">{error}</div>}
        {app && (
          <>
            <h2>{app.company}</h2>
            <div className="drawer-meta">
              <StatusBadge status={app.status} />
              {!!app.automated_screening && <ScreeningTag />}
              {interviewAt && <span className="interview-when">{formatDateTime(interviewAt)}</span>}
              <span className="muted">Applied {formatDate(app.applied_at)}</span>
            </div>

            {canDecline && (
              <div className="banner warn">
                An email asks for something you skip: <span className="strong">{skipRule}</span>.{' '}
                <button className="link" onClick={() => save({ status: 'withdrawn', status_locked: true })}>
                  Mark as declined
                </button>
              </div>
            )}

            <div className="grid2">
              <label>
                Company
                <input value={draft.company} onChange={(e) => setDraft({ ...draft, company: e.target.value })} />
              </label>
              <label>
                Agency <span className="muted small">(if a consultancy intermediates)</span>
                <input value={draft.agency} placeholder="e.g. Tavant" onChange={(e) => setDraft({ ...draft, agency: e.target.value })} />
              </label>
              <label>
                Role
                <input value={draft.role} onChange={(e) => setDraft({ ...draft, role: e.target.value })} />
              </label>
              <label>
                Location
                <input value={draft.location} onChange={(e) => setDraft({ ...draft, location: e.target.value })} />
              </label>
              <label>
                Status
                <select value={app.status} onChange={(e) => save({ status: e.target.value as ApplicationStatus })}>
                  {STATUS_ORDER.map((s) => (
                    <option key={s} value={s}>
                      {STATUS_LABEL[s]}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <label>
              Notes
              <textarea rows={3} value={draft.notes} onChange={(e) => setDraft({ ...draft, notes: e.target.value })} />
            </label>
            <label className="checkbox">
              <input type="checkbox" checked={!!app.status_locked} onChange={(e) => save({ status_locked: e.target.checked })} />
              Lock status (emails won't change it)
            </label>
            {saveError && <div className="banner error">{saveError}</div>}
            <div className="actions">
              <button className="danger" onClick={remove}>
                Delete
              </button>
              <button
                className="primary"
                disabled={!dirty}
                onClick={() =>
                  save({ company: draft.company, agency: draft.agency || null, role: draft.role || null, location: draft.location || null, notes: draft.notes })
                }
              >
                Save changes
              </button>
            </div>

            <div className="drawer-tools">
              <button onClick={reevaluate}>Re-evaluate with AI</button>
              <select value={mergeInto} onChange={(e) => setMergeInto(e.target.value)}>
                <option value="">Merge into…</option>
                {allApps
                  ?.filter((a) => a.id !== id)
                  .map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.company} — {a.role ?? 'role unknown'}
                    </option>
                  ))}
              </select>
              <button disabled={!mergeInto} onClick={merge}>
                Merge
              </button>
            </div>

            <ContactsSection
              contacts={app.contacts}
              onChanged={() => {
                reload();
                onChanged();
              }}
              applicationId={id}
            />

            <h3>Timeline</h3>
            <ol className="timeline">
              {app.events.map((ev) => {
                const email = app.emails.find((e) => e.id === ev.email_id);
                const isNew = newEventIds.has(ev.id);
                return (
                  <li key={ev.id} className={isNew ? 'new' : undefined}>
                    <div className="timeline-head">
                      <StatusBadge status={ev.status} />
                      {isNew && <span className="badge unseen-new">New</span>}
                      <span className="muted small">
                        {ev.count > 1 ? `sent ${ev.count}×, latest ${formatDate(ev.date)}` : formatDate(ev.date)}
                      </span>
                      {email?.folder === 'junk' && <span className="badge junk">Found in Junk</span>}
                      {email?.triage?.skipRule && <span className="badge skip">Skipped: {email.triage.skipRule}</span>}
                    </div>
                    <div>{ev.summary}</div>
                    {ev.scheduled_at && <div className="interview-when small">Scheduled for {formatDateTime(ev.scheduled_at)}</div>}
                    {!!email?.triage?.appliedRules?.length && (
                      <div className="muted small">Rules used: {email.triage.appliedRules.join(' · ')}</div>
                    )}
                    {email && (
                      <div className="muted small">
                        {email.subject} — {email.from_name || email.from_addr}
                      </div>
                    )}
                  </li>
                );
              })}
              {!app.events.length && <li className="muted">No email events yet (added manually).</li>}
            </ol>
          </>
        )}
      </aside>
    </div>
  );
}

interface ContactDraft {
  name: string;
  email: string;
  role: string;
  notes: string;
}

const emptyContactDraft: ContactDraft = { name: '', email: '', role: '', notes: '' };

/** People involved in the process. Senders and signers are recorded automatically; anything can be edited by hand. */
function ContactsSection({ applicationId, contacts, onChanged }: { applicationId: number; contacts: ContactRow[]; onChanged: () => void }) {
  const [editing, setEditing] = useState<number | 'new' | null>(null);
  const [draft, setDraft] = useState<ContactDraft>(emptyContactDraft);
  const [error, setError] = useState<string | null>(null);

  const openNew = () => {
    setDraft(emptyContactDraft);
    setEditing('new');
    setError(null);
  };
  const openEdit = (c: ContactRow) => {
    setDraft({ name: c.name, email: c.email ?? '', role: c.role ?? '', notes: c.notes });
    setEditing(c.id);
    setError(null);
  };
  const payload = () => ({ name: draft.name.trim(), email: draft.email.trim() || null, role: draft.role.trim() || null, notes: draft.notes.trim() });

  const saveContact = async () => {
    setError(null);
    try {
      if (editing === 'new') await api.createContact(applicationId, payload());
      else if (typeof editing === 'number') await api.updateContact(editing, payload());
      setEditing(null);
      onChanged();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const removeContact = async (c: ContactRow) => {
    if (!confirm(`Remove contact "${c.name}"?`)) return;
    setError(null);
    try {
      await api.deleteContact(c.id);
      onChanged();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const form = (
    <div className="contact-form">
      <div className="grid2">
        <label>
          Name
          <input autoFocus value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
        </label>
        <label>
          Role <span className="muted small">(recruiter, hiring manager…)</span>
          <input value={draft.role} onChange={(e) => setDraft({ ...draft, role: e.target.value })} />
        </label>
      </div>
      <label>
        Email or link
        <input placeholder="priya@tavant.com, LinkedIn URL…" value={draft.email} onChange={(e) => setDraft({ ...draft, email: e.target.value })} />
      </label>
      <label>
        Notes
        <textarea rows={2} value={draft.notes} onChange={(e) => setDraft({ ...draft, notes: e.target.value })} />
      </label>
      {error && <div className="banner error">{error}</div>}
      <div className="actions">
        <button className="link" onClick={() => setEditing(null)}>
          Cancel
        </button>
        <button className="primary" disabled={!draft.name.trim()} onClick={saveContact}>
          Save contact
        </button>
      </div>
    </div>
  );

  return (
    <>
      <h3>
        Contacts <span className="muted small">people emailing you about this process appear here automatically</span>
      </h3>
      <ul className="contacts">
        {contacts.map((c) => (
          <li key={c.id}>
            {editing === c.id ? (
              form
            ) : (
              <div className="contact-row">
                <div>
                  <span className="strong">{c.name}</span>
                  {c.role && <span className="muted"> — {c.role}</span>}
                  {c.email && <div className="muted small">{c.email}</div>}
                  {c.notes && <div className="muted small">{c.notes}</div>}
                </div>
                <div className="contact-actions">
                  <button className="link" onClick={() => openEdit(c)}>
                    Edit
                  </button>
                  <button className="link" onClick={() => removeContact(c)}>
                    Remove
                  </button>
                </div>
              </div>
            )}
          </li>
        ))}
        {!contacts.length && editing !== 'new' && <li className="muted small">No contacts yet.</li>}
      </ul>
      {editing === 'new' ? form : editing === null ? <button className="link" onClick={openNew}>+ Add contact</button> : null}
    </>
  );
}
