import { useEffect, useRef, useState } from 'react';
import { api, type Health, type RefreshStatus } from './api.ts';
import { RefreshBar } from './components/RefreshBar.tsx';
import { SettingsTab } from './components/SettingsTab.tsx';
import { TrackerTab } from './components/TrackerTab.tsx';

type Tab = 'tracker' | 'settings';
const STALE_DAYS = 7;

export function App() {
  const [tab, setTab] = useState<Tab>('tracker');
  const [status, setStatus] = useState<RefreshStatus | null>(null);
  const [health, setHealth] = useState<Health | null>(null);
  const [version, setVersion] = useState(0);
  const [startError, setStartError] = useState<string | null>(null);
  const wasRunning = useRef(false);

  const running = !!status?.progress.running;

  const pollNow = useRef<() => void>(() => {});

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      clearTimeout(timer);
      try {
        const s = await api.refreshStatus();
        setStatus(s);
        if (wasRunning.current && !s.progress.running) setVersion((v) => v + 1);
        wasRunning.current = s.progress.running;
        timer = setTimeout(poll, s.progress.running ? 1500 : 15000);
      } catch {
        timer = setTimeout(poll, 5000);
      }
    };
    pollNow.current = poll;
    poll();
    return () => clearTimeout(timer);
  }, []);

  /** Call after starting a background job (e.g. re-evaluate) so the header shows its progress straight away. */
  const onJobStarted = () => {
    wasRunning.current = true;
    pollNow.current();
  };

  useEffect(() => {
    api.health().then(setHealth).catch(() => setHealth(null));
  }, [version, tab]);

  const startRefresh = async () => {
    setStartError(null);
    try {
      const progress = await api.startRefresh();
      wasRunning.current = true;
      setStatus((s) => (s ? { ...s, progress } : s));
    } catch (e) {
      setStartError((e as Error).message);
    }
  };

  const ready = !!health?.auth.connected && !!health?.codex.loggedIn;
  const lastSuccess = status?.lastSuccessAt;
  const stale = !lastSuccess || Date.now() - Date.parse(lastSuccess) > STALE_DAYS * 86_400_000;

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">Job Tracker</div>
        <nav className="tabs">
          {(
            [
              ['tracker', 'Job Tracker'],
              ['settings', 'Settings'],
            ] as const
          ).map(([key, label]) => (
            <button key={key} className={tab === key ? 'tab active' : 'tab'} onClick={() => setTab(key)}>
              {label}
            </button>
          ))}
        </nav>
        <RefreshBar status={status} running={running} ready={ready} onRefresh={startRefresh} onSetup={() => setTab('settings')} health={health} />
      </header>

      {startError && <div className="banner error">{startError}</div>}
      {ready && stale && !running && (
        <div className="banner warn">
          {lastSuccess
            ? `Last successful refresh was over ${STALE_DAYS} days ago.`
            : 'No successful refresh yet.'}{' '}
          Outlook deletes Junk mail after about 10 days, so refresh at least weekly to catch misfiled job emails.
        </div>
      )}

      <main className="content">
        {tab === 'tracker' && <TrackerTab version={version} onChanged={() => setVersion((v) => v + 1)} onJobStarted={onJobStarted} />}
        {tab === 'settings' && (
          <SettingsTab health={health} running={running} onChanged={() => setVersion((v) => v + 1)} onJobStarted={onJobStarted} />
        )}
      </main>
    </div>
  );
}
