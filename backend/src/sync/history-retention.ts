const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

const KEEP_NEWEST = 10;
const HOURLY_WINDOW_MS = DAY_MS;
const DAILY_WINDOW_MS = 30 * DAY_MS;
/** Kept even when they are larger than the size limit. */
const MIN_VERSIONS = 3;
const DEFAULT_MAX_MB = 100;

export interface HistoryMeta {
  id: number;
  replacedAt: number;
  size: number;
}

export function historyMaxBytes(raw = process.env.HISTORY_MAX_MB): number {
  const value = Number(raw?.trim() || DEFAULT_MAX_MB);
  return (Number.isFinite(value) && value > 0 ? value : DEFAULT_MAX_MB) * 1024 * 1024;
}

/**
 * The IDs to delete from one account's history, given newest first. Kept are the
 * last 10 versions, the newest of each hour for 24 hours and the newest of each
 * day for 30 days, as long as they fit into `maxBytes`.
 */
export function selectExpired(entries: readonly HistoryMeta[], now: number, maxBytes: number): number[] {
  const hours = new Set<number>();
  const days = new Set<number>();
  const expired: number[] = [];
  let kept = 0;
  let bytes = 0;

  entries.forEach((entry, index) => {
    const age = now - entry.replacedAt;
    let wanted = index < KEEP_NEWEST;
    if (age < HOURLY_WINDOW_MS) {
      const hour = Math.floor(entry.replacedAt / HOUR_MS);
      if (!hours.has(hour)) wanted = true;
      hours.add(hour);
    }
    if (age < DAILY_WINDOW_MS) {
      const day = Math.floor(entry.replacedAt / DAY_MS);
      if (!days.has(day)) wanted = true;
      days.add(day);
    }

    // Once one version no longer fits, all older ones go as well.
    if (wanted && (kept < MIN_VERSIONS || bytes + entry.size <= maxBytes)) {
      kept += 1;
      bytes += entry.size;
    } else {
      if (wanted) bytes = Number.POSITIVE_INFINITY;
      expired.push(entry.id);
    }
  });

  return expired;
}
