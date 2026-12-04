import type { Health, Progress, RefreshStatus } from '../api.ts';
import { timeAgo } from '../util.ts';

function describe(p: Progress): string {
  switch (p.phase) {
    case 'fetching':
      return `Reading Outlook… Inbox ${p.fetched.inbox} · Junk ${p.fetched.junk}`;
    case 'filtering':
      return `Filtering ${p.newEmails} new emails…`;
    case 'screening':
      return `AI screening ${p.screened}/${p.toScreen}…`;
    case 'analyzing':
      return `AI reading ${p.analyzed}/${p.toAnalyze} relevant emails…`;
    default:
      return '';
  }
}

function summary(p: Progress): string {
  const parts = [`${p.newEmails} new (Inbox ${p.fetched.inbox}, Junk ${p.fetched.junk} scanned)`];
  const noise = p.prefiltered + p.screenedOut + p.ignored;
  if (noise) parts.push(`${noise} not job-related`);
  if (p.created) parts.push(`${p.created} new applications`);
  if (p.updated) parts.push(`${p.updated} updates`);
  if (p.review) parts.push(`${p.review} to review`);
  return parts.join(' · ');
}

interface Props {
  status: RefreshStatus | null;
  health: Health | null;
  running: boolean;
  ready: boolean;
  onRefresh: () => void;
  onSetup: () => void;
}

export function RefreshBar({ status, health, running, ready, onRefresh, onSetup }: Props) {
  const p = status?.progress;
  const finished = p && p.phase === 'done';
  return (
    <div className="refresh">
      <div className="refresh-text">
        {running && p ? (
          <span className="pulse">{describe(p)}</span>
        ) : !ready ? (
          <button className="link" onClick={onSetup}>
            {!health?.auth.connected ? 'Connect Outlook to start' : 'Codex is not ready — see Settings'}
          </button>
        ) : finished ? (
          <span title={p.errors.join('\n')}>
            {p.errors.length ? <span className="warn-text">Finished with issues · </span> : null}
            {summary(p)}
          </span>
        ) : (
          <span className="muted">Last refreshed {timeAgo(status?.lastSuccessAt)}</span>
        )}
      </div>
      <button className="primary" onClick={onRefresh} disabled={running || !ready}>
        {running ? 'Refreshing…' : 'Refresh'}
      </button>
    </div>
  );
}
