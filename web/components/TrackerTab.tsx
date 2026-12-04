import { useMemo, useState } from 'react';
import { api, type ApplicationListItem, type ApplicationRow, type ApplicationStatus } from '../api.ts';
import { EVENT_LABEL, STATUS_LABEL, STATUS_ORDER, formatDate, formatDateTime, useLoad } from '../util.ts';
import { AddApplicationForm } from './AddApplicationForm.tsx';
import { ApplicationDrawer } from './ApplicationDrawer.tsx';
import { EmailQueue } from './EmailQueue.tsx';

type View = 'applications' | 'review' | 'ignored';

export function StatusBadge({ status }: { status: ApplicationStatus | 'screening' }) {
  return <span className={`badge s-${status}`}>{EVENT_LABEL[status]}</span>;
}

/** Dot-style marker for applications with changes you haven't opened yet. */
export function UnseenBadge({ app }: { app: ApplicationListItem }) {
  if (!app.unseen) return null;
  return (
    <span className={`badge unseen-${app.unseen}`} title={app.unseen === 'new' ? 'New application' : (app.unseen_summary ?? 'Updated')}>
      {app.unseen === 'new' ? 'New' : 'Updated'}
    </span>
  );
}

/** Shown next to the status when an automated screening step (e.g. one-way video) was requested. */
export function ScreeningTag() {
  return (
    <span className="badge tag" title="An automated screening step was requested (one-way video, profile builder, AI chat)">
      Automated screening
    </span>
  );
}

/** Applications that are over: hidden from the default view but still counted in the stats. */
const CLOSED: ApplicationStatus[] = ['rejected', 'withdrawn', 'no_response'];
const SHOW_CLOSED_KEY = 'jobtracker.showClosed';

export function TrackerTab({ version, onChanged, onJobStarted }: { version: number; onChanged: () => void; onJobStarted: () => void }) {
  const [view, setView] = useState<View>('applications');
  const [layout, setLayout] = useState<'table' | 'board'>('table');
  const [filter, setFilter] = useState<ApplicationStatus | 'all' | 'active'>('all');
  const [query, setQuery] = useState('');
  const [openId, setOpenId] = useState<number | null>(null);
  const [adding, setAdding] = useState(false);
  const [unseenOnly, setUnseenOnly] = useState(false);
  const [showClosed, setShowClosed] = useState(() => localStorage.getItem(SHOW_CLOSED_KEY) === '1');

  const apps = useLoad(api.applications, [version]);
  const stats = useLoad(api.stats, [version]);
  const reviewCount = stats.data?.emails.review ?? 0;
  const unseenCount = (apps.data ?? []).filter((a) => a.unseen).length;
  const showUnseenOnly = unseenOnly && unseenCount > 0;
  const closedCount = (apps.data ?? []).filter((a) => CLOSED.includes(a.status)).length;

  const toggleClosed = (value: boolean) => {
    setShowClosed(value);
    localStorage.setItem(SHOW_CLOSED_KEY, value ? '1' : '0');
  };

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const specificStatus = filter !== 'all' && filter !== 'active';
    return (apps.data ?? []).filter((a) => {
      if (showUnseenOnly && !a.unseen) return false;
      if (filter === 'active' && CLOSED.includes(a.status)) return false;
      if (specificStatus && a.status !== filter) return false;
      // Closed applications stay hidden unless asked for: via the toggle, a status filter, or a search.
      if (!showClosed && !specificStatus && !q && CLOSED.includes(a.status)) return false;
      return !q || `${a.company} ${a.agency ?? ''} ${a.role ?? ''} ${a.location ?? ''}`.toLowerCase().includes(q);
    });
  }, [apps.data, filter, query, showClosed, showUnseenOnly]);

  const by = stats.data?.byStatus ?? {};
  const cards: { label: string; value: number | string; cls?: string; onClick?: () => void; active?: boolean }[] = [
    { label: 'Applications', value: stats.data?.total ?? 0 },
    { label: 'Waiting', value: (by.applied ?? 0) + (by.acknowledged ?? 0) },
    { label: 'In process', value: (by.assessment ?? 0) + (by.interview ?? 0), cls: 's-interview' },
    { label: 'Offers', value: by.offer ?? 0, cls: 's-offer' },
    {
      label: 'Rejected',
      value: by.rejected ?? 0,
      cls: 's-rejected',
      active: view === 'applications' && filter === 'rejected',
      onClick: () => {
        setView('applications');
        setFilter(filter === 'rejected' ? 'all' : 'rejected');
      },
    },
    { label: 'No response', value: by.no_response ?? 0 },
    { label: 'Response rate', value: `${Math.round((stats.data?.responseRate ?? 0) * 100)}%` },
  ];

  return (
    <div className="tracker">
      <section className="stats">
        {cards.map(({ label, value, cls, onClick, active }) =>
          onClick ? (
            <button key={label} className={`stat clickable ${cls ?? ''} ${active ? 'selected' : ''}`} onClick={onClick} title="Click to show or clear this filter">
              <div className="stat-value">{value}</div>
              <div className="stat-label">{label}</div>
            </button>
          ) : (
            <div key={label} className={`stat ${cls ?? ''}`}>
              <div className="stat-value">{value}</div>
              <div className="stat-label">{label}</div>
            </div>
          ),
        )}
      </section>

      <div className="subnav">
        <button
          className={view === 'applications' && !showUnseenOnly ? 'chip active' : 'chip'}
          onClick={() => {
            setView('applications');
            setUnseenOnly(false);
          }}
        >
          Applications
        </button>
        {unseenCount > 0 && (
          <button
            className={showUnseenOnly ? 'chip active' : 'chip'}
            onClick={() => {
              setView('applications');
              setUnseenOnly((v) => !v);
            }}
            title="Show only applications with changes you haven't opened"
          >
            Updates <span className="count">{unseenCount}</span>
          </button>
        )}
        <button className={view === 'review' ? 'chip active' : 'chip'} onClick={() => setView('review')}>
          Review {reviewCount > 0 && <span className="count">{reviewCount}</span>}
        </button>
        <button className={view === 'ignored' ? 'chip active' : 'chip'} onClick={() => setView('ignored')}>
          Ignored
        </button>
      </div>

      {view === 'applications' && (
        <section className="card">
          <div className="toolbar">
            <input className="search" placeholder="Search company, role, location…" value={query} onChange={(e) => setQuery(e.target.value)} />
            <select value={filter} onChange={(e) => setFilter(e.target.value as typeof filter)}>
              <option value="all">All statuses</option>
              <option value="active">Active only</option>
              {STATUS_ORDER.map((s) => (
                <option key={s} value={s}>
                  {STATUS_LABEL[s]}
                </option>
              ))}
            </select>
            <label className="checkbox toolbar-check" title="Rejected, withdrawn and no-response applications">
              <input type="checkbox" checked={showClosed} onChange={(e) => toggleClosed(e.target.checked)} />
              Show closed ({closedCount})
            </label>
            <div className="segmented">
              <button className={layout === 'table' ? 'active' : ''} onClick={() => setLayout('table')}>
                Table
              </button>
              <button className={layout === 'board' ? 'active' : ''} onClick={() => setLayout('board')}>
                Board
              </button>
            </div>
            <button onClick={() => setAdding(true)}>+ Add</button>
          </div>

          {apps.error && <div className="banner error">{apps.error}</div>}
          {apps.data && !apps.data.length ? (
            <div className="empty-state">
              <p>No applications yet.</p>
              <p className="muted">Click Refresh to scan your Inbox and Junk, or add one manually.</p>
            </div>
          ) : apps.data && !filtered.length ? (
            <div className="empty-state muted">
              Nothing matches.{closedCount > 0 && !showClosed ? ` ${closedCount} closed applications are hidden.` : ''}
            </div>
          ) : layout === 'table' ? (
            <ApplicationsTable rows={filtered} onOpen={setOpenId} />
          ) : (
            <Board rows={filtered} onOpen={setOpenId} />
          )}
        </section>
      )}

      {view !== 'applications' && <EmailQueue kind={view} version={version} onChanged={onChanged} />}

      {adding && (
        <AddApplicationForm
          onClose={() => setAdding(false)}
          onSaved={() => {
            setAdding(false);
            onChanged();
          }}
        />
      )}
      {openId !== null && <ApplicationDrawer id={openId} onClose={() => setOpenId(null)} onChanged={onChanged} onJobStarted={onJobStarted} />}
    </div>
  );
}

type SortKey = 'company' | 'role' | 'status' | 'last_update_at' | 'applied_at';
const DATE_KEYS: SortKey[] = ['last_update_at', 'applied_at'];

const COLUMNS: { key: SortKey; label: string }[] = [
  { key: 'company', label: 'Company' },
  { key: 'role', label: 'Role' },
  { key: 'status', label: 'Status' },
  { key: 'last_update_at', label: 'Last update' },
  { key: 'applied_at', label: 'Applied' },
];

function compare(a: ApplicationRow, b: ApplicationRow, key: SortKey): number {
  if (key === 'status') return STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status);
  return (a[key] ?? '').localeCompare(b[key] ?? '', undefined, { sensitivity: 'base' });
}

function ApplicationsTable({ rows, onOpen }: { rows: ApplicationListItem[]; onOpen: (id: number) => void }) {
  // Newest update first by default; click a header to sort by it, click again to reverse.
  const [sort, setSort] = useState<{ key: SortKey; dir: 'asc' | 'desc' }>({ key: 'last_update_at', dir: 'desc' });
  const click = (key: SortKey) =>
    setSort((s) => (s.key === key ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: DATE_KEYS.includes(key) ? 'desc' : 'asc' }));

  const sorted = useMemo(
    () =>
      [...rows].sort((a, b) => {
        const c = compare(a, b, sort.key);
        return (sort.dir === 'asc' ? c : -c) || b.last_update_at.localeCompare(a.last_update_at);
      }),
    [rows, sort],
  );

  return (
    <table className="table">
      <thead>
        <tr>
          {COLUMNS.map(({ key, label }) => (
            <th key={key} className="sortable" onClick={() => click(key)} aria-sort={sort.key === key ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
              {label}
              <span className="sort-arrow">{sort.key === key ? (sort.dir === 'asc' ? ' ▲' : ' ▼') : ''}</span>
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {sorted.map((a) => (
          <tr key={a.id} onClick={() => onOpen(a.id)} className={a.status === 'rejected' ? 'row-rejected' : ''}>
            <td className="strong">
              {a.company} <UnseenBadge app={a} />
              {a.agency && <div className="muted small">via {a.agency}</div>}
              {a.location && <div className="muted small">{a.location}</div>}
            </td>
            <td>{a.role ?? <span className="muted">—</span>}</td>
            <td>
              <StatusBadge status={a.status} />
              {!!a.automated_screening && <ScreeningTag />}
              {!!a.status_locked && <span className="muted small" title="Status set manually"> (locked)</span>}
              {a.interview_at && <div className="interview-when small">{formatDateTime(a.interview_at)}</div>}
            </td>
            <td>{formatDate(a.last_update_at)}</td>
            <td>{formatDate(a.applied_at)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Board({ rows, onOpen }: { rows: ApplicationListItem[]; onOpen: (id: number) => void }) {
  const columns = STATUS_ORDER.filter((s) => !CLOSED.includes(s) || rows.some((r) => r.status === s));
  return (
    <div className="board">
      {columns.map((s) => {
        const items = rows.filter((r) => r.status === s);
        return (
          <div key={s} className="column">
            <div className="column-head">
              <StatusBadge status={s} /> <span className="muted">{items.length}</span>
            </div>
            {items.map((a) => (
              <button key={a.id} className="board-card" onClick={() => onOpen(a.id)}>
                <div className="strong">
                  {a.company} <UnseenBadge app={a} />
                </div>
                {a.agency && <div className="muted small">via {a.agency}</div>}
                <div className="muted small">{a.role ?? 'Role unknown'}</div>
                <div className="muted small">{formatDate(a.last_update_at)}</div>
                {a.interview_at && <div className="interview-when small">{formatDateTime(a.interview_at)}</div>}
                {!!a.automated_screening && <ScreeningTag />}
              </button>
            ))}
          </div>
        );
      })}
    </div>
  );
}
