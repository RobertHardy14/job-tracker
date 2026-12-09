import { useEffect, useState } from 'react';
import { api, type Health, type RuleRow, type RuleType, type Settings } from '../api.ts';
import { useLoad } from '../util.ts';

const lines = (text: string) =>
  text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

interface SettingsProps {
  health: Health | null;
  running: boolean;
  onChanged: () => void;
  onJobStarted: () => void;
}

export function SettingsTab({ health, running, onChanged, onJobStarted }: SettingsProps) {
  return (
    <div className="settings">
      <OutlookCard health={health} onChanged={onChanged} />
      <CodexCard health={health} />
      <RulesCard running={running} onJobStarted={onJobStarted} />
      <PreferencesCard />
      <SafeSendersCard />
    </div>
  );
}

function OutlookCard({ health, onChanged }: { health: Health | null; onChanged: () => void }) {
  const [auth, setAuth] = useState(health?.auth ?? null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setAuth(health?.auth ?? null), [health]);

  useEffect(() => {
    if (!auth?.pending) return;
    const t = setInterval(async () => {
      const s = await api.health();
      setAuth(s.auth);
      if (!s.auth.pending) onChanged();
    }, 1500);
    return () => clearInterval(t);
  }, [auth?.pending, onChanged]);

  const connect = async () => {
    setError(null);
    try {
      await api.connect();
      setAuth((a) => (a ? { ...a, pending: true } : a));
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const disconnect = async () => {
    await api.disconnect();
    onChanged();
  };

  return (
    <section className="card">
      <h3>Outlook</h3>
      {!auth ? (
        <p className="muted">Loading…</p>
      ) : !auth.configured ? (
        <p>
          <span className="warn-text">Not configured.</span> Add your Azure app's client ID to <code>.env</code> as{' '}
          <code>MS_CLIENT_ID</code> and restart the server (see README, "One-time setup").
        </p>
      ) : auth.connected ? (
        <>
          <p>
            Connected as <span className="strong">{auth.account}</span> (read-only: Inbox and Junk).
          </p>
          <button onClick={disconnect}>Disconnect</button>
        </>
      ) : (
        <>
          <p>Sign in with your Microsoft account. A browser tab opens on Microsoft's sign-in page; this is only needed once.</p>
          <button className="primary" onClick={connect} disabled={auth.pending}>
            {auth.pending ? 'Waiting for sign-in in your browser…' : 'Connect Outlook'}
          </button>
        </>
      )}
      {(error || auth?.error) && <div className="banner error">{error || auth?.error}</div>}
    </section>
  );
}

function CodexCard({ health }: { health: Health | null }) {
  const c = health?.codex;
  const llm = health?.llm;
  if (llm?.provider === 'gemini') {
    return (
      <section className="card">
        <h3>AI (Gemini free tier)</h3>
        {llm.ready ? (
          <p>Ready. Using the Gemini API free tier — no subscription needed; each Refresh uses a little of the daily free quota.</p>
        ) : (
          <p className="warn-text">
            GEMINI_API_KEY is not set. Create a free key at <code>aistudio.google.com</code> and add it to .env.
          </p>
        )}
        <p className="muted small">{llm.detail}</p>
      </section>
    );
  }
  return (
    <section className="card">
      <h3>AI (Codex on your ChatGPT plan)</h3>
      {!c ? (
        <p className="muted">Checking…</p>
      ) : !c.found ? (
        <p className="warn-text">Codex CLI not found. Install the Codex app, or set CODEX_PATH in .env.</p>
      ) : !c.loggedIn ? (
        <p className="warn-text">
          Codex is installed but not signed in. Run <code>codex login</code> and choose "Sign in with ChatGPT".
        </p>
      ) : (
        <p>Ready. Signed in with ChatGPT; each Refresh uses a little of your plan's Codex usage.</p>
      )}
      {c?.path && <p className="muted small">{c.path}</p>}
    </section>
  );
}

const RULE_TYPE_LABEL: Record<RuleType, string> = {
  status: 'Status meaning',
  linking: 'Linking',
  skip: 'Things I skip',
  reminders: 'Reminders',
};

function RulesCard({ running, onJobStarted }: { running: boolean; onJobStarted: () => void }) {
  const { data, error, reload } = useLoad(api.rules, []);
  const [editing, setEditing] = useState<number | 'new' | null>(null);
  const [draft, setDraft] = useState<{ name: string; instruction: string; type: RuleType }>({ name: '', instruction: '', type: 'status' });
  const [message, setMessage] = useState<string | null>(null);

  const edit = (rule: RuleRow | null) => {
    setMessage(null);
    setEditing(rule ? rule.id : 'new');
    setDraft(rule ? { name: rule.name, instruction: rule.instruction, type: rule.type } : { name: '', instruction: '', type: 'status' });
  };
  const run = async (fn: () => Promise<unknown>) => {
    setMessage(null);
    try {
      await fn();
      reload();
    } catch (e) {
      setMessage((e as Error).message);
    }
  };
  const save = () =>
    run(async () => {
      await (editing === 'new' ? api.createRule(draft) : api.updateRule(editing as number, draft));
      setEditing(null);
    });

  const reevaluateAll = async () => {
    setMessage(null);
    try {
      const { count } = await api.reevaluatePreview();
      if (!count) return setMessage('Nothing to re-evaluate yet.');
      if (!confirm(`This re-reads ${count} emails with the AI using your current rules, and rebuilds the applications created from email. Edits you made by hand (notes, locked statuses) are kept. Continue?`)) return;
      await api.reevaluate();
      onJobStarted();
    } catch (e) {
      setMessage((e as Error).message);
    }
  };

  return (
    <section className="card">
      <h3>Rules</h3>
      <p className="muted">
        The AI follows these rules when it reads your emails and decides which application they belong to. New rules apply to
        future emails; use "Re-evaluate" to apply them to emails already read.
      </p>
      {error && <div className="banner error">{error}</div>}
      <ul className="rules">
        {data?.map((r) =>
          editing === r.id ? (
            <li key={r.id} className="rule editing">
              <RuleForm draft={draft} setDraft={setDraft} onSave={save} onCancel={() => setEditing(null)} />
            </li>
          ) : (
            <li key={r.id} className={r.enabled ? 'rule' : 'rule off'}>
              <label className="checkbox">
                <input type="checkbox" checked={!!r.enabled} onChange={(e) => run(() => api.updateRule(r.id, { enabled: e.target.checked }))} />
                <span className="strong">{r.name}</span>
                <span className="badge">{RULE_TYPE_LABEL[r.type]}</span>
              </label>
              <div className="small">{r.instruction}</div>
              <div className="rule-actions">
                <button onClick={() => edit(r)}>Edit</button>
                <button className="danger" onClick={() => confirm(`Delete the rule "${r.name}"?`) && run(() => api.deleteRule(r.id))}>
                  Delete
                </button>
              </div>
            </li>
          ),
        )}
      </ul>
      {editing === 'new' && (
        <div className="rule editing">
          <RuleForm draft={draft} setDraft={setDraft} onSave={save} onCancel={() => setEditing(null)} />
        </div>
      )}
      {message && <div className="banner error">{message}</div>}
      <div className="actions">
        <button onClick={reevaluateAll} disabled={running}>
          Re-evaluate all emails
        </button>
        <button className="primary" onClick={() => edit(null)} disabled={editing !== null}>
          + Add rule
        </button>
      </div>
    </section>
  );
}

function RuleForm({
  draft,
  setDraft,
  onSave,
  onCancel,
}: {
  draft: { name: string; instruction: string; type: RuleType };
  setDraft: (d: { name: string; instruction: string; type: RuleType }) => void;
  onSave: () => void;
  onCancel: () => void;
}) {
  return (
    <>
      <div className="grid2">
        <label>
          Name
          <input value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
        </label>
        <label>
          Type
          <select value={draft.type} onChange={(e) => setDraft({ ...draft, type: e.target.value as RuleType })}>
            {(Object.keys(RULE_TYPE_LABEL) as RuleType[]).map((t) => (
              <option key={t} value={t}>
                {RULE_TYPE_LABEL[t]}
              </option>
            ))}
          </select>
        </label>
      </div>
      <label>
        Instruction
        <textarea rows={3} value={draft.instruction} onChange={(e) => setDraft({ ...draft, instruction: e.target.value })} />
      </label>
      {draft.type === 'skip' && <p className="muted small">Emails that ask for this get a "Skipped" tag, with a one-click Declined button on the application.</p>}
      <div className="actions">
        <button onClick={onCancel}>Cancel</button>
        <button className="primary" disabled={!draft.name.trim() || !draft.instruction.trim()} onClick={onSave}>
          Save
        </button>
      </div>
    </>
  );
}

function PreferencesCard() {
  const { data, error } = useLoad(api.settings, []);
  const [form, setForm] = useState<{ lookbackDays: number; noResponseDays: number; noResponseInProcessDays: number; drop: string; keep: string } | null>(null);
  const [saved, setSaved] = useState<string | null>(null);

  useEffect(() => {
    if (data)
      setForm({
        lookbackDays: data.lookbackDays,
        noResponseDays: data.noResponseDays,
        noResponseInProcessDays: data.noResponseInProcessDays,
        drop: data.extraDropPatterns.join('\n'),
        keep: data.extraKeepPatterns.join('\n'),
      });
  }, [data]);

  const save = async () => {
    if (!form) return;
    setSaved(null);
    try {
      const patch: Partial<Settings> = {
        lookbackDays: form.lookbackDays,
        noResponseDays: form.noResponseDays,
        noResponseInProcessDays: form.noResponseInProcessDays,
        extraDropPatterns: lines(form.drop),
        extraKeepPatterns: lines(form.keep),
      };
      await api.updateSettings(patch);
      setSaved('Saved');
    } catch (e) {
      setSaved((e as Error).message);
    }
  };

  if (error) return <div className="banner error">{error}</div>;
  if (!form) return null;
  const firstRunDone = !!data && Object.keys(data.watermarks).length > 0;
  return (
    <section className="card">
      <h3>Preferences</h3>
      <div className="grid2">
        <label>
          First refresh looks back (days)
          <input type="number" min={1} max={365} value={form.lookbackDays} onChange={(e) => setForm({ ...form, lookbackDays: Number(e.target.value) })} />
          {firstRunDone && <span className="muted small">Already used; later refreshes only fetch new mail.</span>}
        </label>
        <label>
          Mark "No response" after (days, applied/acknowledged)
          <input type="number" min={1} max={365} value={form.noResponseDays} onChange={(e) => setForm({ ...form, noResponseDays: Number(e.target.value) })} />
        </label>
        <label>
          Mark "No response" after (days, assessment/interview)
          <input type="number" min={1} max={365} value={form.noResponseInProcessDays} onChange={(e) => setForm({ ...form, noResponseInProcessDays: Number(e.target.value) })} />
        </label>
        <label>
          Extra subjects to always skip (regex, one per line)
          <textarea rows={4} value={form.drop} onChange={(e) => setForm({ ...form, drop: e.target.value })} placeholder="^Weekly digest" />
        </label>
        <label>
          Extra subjects to always send to the AI (regex, one per line)
          <textarea rows={4} value={form.keep} onChange={(e) => setForm({ ...form, keep: e.target.value })} placeholder="convocatoria" />
        </label>
      </div>
      <div className="actions">
        {saved && <span className="muted">{saved}</span>}
        <button className="primary" onClick={save}>
          Save
        </button>
      </div>
    </section>
  );
}

function SafeSendersCard() {
  const { data, reload } = useLoad(api.safeSenders, []);
  const [copied, setCopied] = useState(false);
  if (!data) return null;
  const pending = data.filter((d) => !d.added);

  const copy = async () => {
    await navigator.clipboard.writeText(pending.map((d) => d.domain).join('\n'));
    setCopied(true);
  };
  const markAll = async () => {
    const settings = await api.settings();
    await api.updateSettings({ safeSendersAdded: [...new Set([...settings.safeSendersAdded, ...pending.map((d) => d.domain)])] });
    reload();
  };

  return (
    <section className="card">
      <h3>Safe senders (keep job emails out of Junk)</h3>
      <p className="muted">
        Add these domains in Outlook → Settings → Mail → Junk email → Safe senders and domains. Company domains come from your
        tracked applications; the rest are common hiring platforms.
      </p>
      <div className="domains">
        {data.map((d) => (
          <span key={d.domain} className={`domain ${d.added ? 'added' : ''}`} title={d.seenInJunk ? 'Some of their mail landed in Junk' : ''}>
            {d.domain}
            {d.seenInJunk && <span className="badge junk">Junk</span>}
          </span>
        ))}
      </div>
      <div className="actions">
        <button onClick={copy} disabled={!pending.length}>
          {copied ? 'Copied' : `Copy ${pending.length} domains`}
        </button>
        <button onClick={markAll} disabled={!pending.length}>
          Mark all as added
        </button>
      </div>
    </section>
  );
}
