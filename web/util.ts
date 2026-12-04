import { useCallback, useEffect, useState } from 'react';
import type { ApplicationStatus, EmailStatus } from './api.ts';

export const STATUS_LABEL: Record<ApplicationStatus, string> = {
  applied: 'Applied',
  acknowledged: 'Acknowledged',
  assessment: 'Assessment',
  interview: 'Interview',
  offer: 'Offer',
  rejected: 'Rejected',
  withdrawn: 'Withdrawn',
  no_response: 'No response',
};

/** Timeline entries and review choices can also be "Automated screening", which is a tag, not an application status. */
export const EVENT_LABEL: Record<ApplicationStatus | 'screening', string> = { ...STATUS_LABEL, screening: 'Automated screening' };

export const STATUS_ORDER: ApplicationStatus[] = ['applied', 'acknowledged', 'assessment', 'interview', 'offer', 'rejected', 'no_response', 'withdrawn'];

export const EMAIL_STATUS_OPTIONS: EmailStatus[] = ['applied', 'acknowledged', 'screening', 'assessment', 'interview', 'offer', 'rejected', 'withdrawn'];

export function formatDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

/** Date + time for scheduled interviews. Date-only values stay date-only and are parsed as local dates. */
export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  if (iso.length <= 10) {
    const [y, m, d] = iso.slice(0, 10).split('-').map(Number);
    return new Date(y, m - 1, d).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
  }
  return new Date(iso).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
}

export function timeAgo(iso: string | null | undefined): string {
  if (!iso) return 'never';
  const mins = Math.round((Date.now() - Date.parse(iso)) / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} days ago`;
}

/** Loads data and reloads whenever any dependency (e.g. a refresh "version") changes. */
export function useLoad<T>(load: () => Promise<T>, deps: unknown[]) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  useEffect(() => {
    let alive = true;
    load()
      .then((d) => alive && (setData(d), setError(null)))
      .catch((e: Error) => alive && setError(e.message));
    return () => {
      alive = false;
    };
  }, [...deps, tick]);
  return { data, error, reload };
}
