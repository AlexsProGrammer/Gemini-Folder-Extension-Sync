import { describe, expect, it } from 'vitest';
import { historyMaxBytes, selectExpired, type HistoryMeta } from './history-retention';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Half past twelve, so that neighbouring minutes share an hour and a day. */
const NOW = Date.UTC(2026, 0, 31, 12, 30);
const NO_LIMIT = Number.MAX_SAFE_INTEGER;

/** Newest first, one entry per age. The ID is the position. */
const entries = (ages: number[], size = 1): HistoryMeta[] =>
  ages.map((age, id) => ({ id, replacedAt: NOW - age, size }));

const kept = (list: HistoryMeta[], maxBytes = NO_LIMIT): number[] => {
  const expired = new Set(selectExpired(list, NOW, maxBytes));
  return list.filter((entry) => !expired.has(entry.id)).map((entry) => entry.id);
};

const range = (length: number): number[] => Array.from({ length }, (_, index) => index);

describe('history retention', () => {
  it('keeps the last 10 versions, however old they are', () => {
    const old = entries(range(12).map((i) => 100 * DAY + i * MINUTE));
    expect(kept(old)).toEqual(range(10));
  });

  it('thins autosaves within one hour to the last 10', () => {
    expect(kept(entries(range(30).map((i) => i * 1000)))).toEqual(range(10));
  });

  it('keeps the newest version of each hour for 24 hours', () => {
    // Two versions in each of 30 past hours.
    const list = entries(range(30).flatMap((h) => [h * HOUR, h * HOUR + MINUTE]));
    const result = kept(list);
    // Every even ID is the newer of its hour.
    for (let hour = 0; hour < 24; hour += 1) expect(result).toContain(hour * 2);
    expect(result).not.toContain(2 * 10 + 1);
    // Older than 24 hours: only one per day is left.
    expect(result).not.toContain(2 * 26);
  });

  it('keeps the newest version of each day for 30 days', () => {
    const list = entries(range(40).flatMap((d) => [d * DAY, d * DAY + 2 * HOUR]));
    const result = kept(list);
    for (let day = 0; day < 30; day += 1) expect(result).toContain(day * 2);
    expect(result).not.toContain(2 * 20 + 1);
    expect(result).not.toContain(2 * 30);
    expect(result).not.toContain(2 * 39);
  });

  it('drops the oldest versions above the size limit', () => {
    const list = entries(range(10).map((i) => i * MINUTE), 10);
    expect(kept(list, 55)).toEqual(range(5));
  });

  it('always keeps 3 versions', () => {
    expect(kept(entries([0, MINUTE, 2 * MINUTE, 3 * MINUTE], 1000), 10)).toEqual([0, 1, 2]);
  });

  it('reads HISTORY_MAX_MB, defaulting to 100', () => {
    expect(historyMaxBytes('5')).toBe(5 * 1024 * 1024);
    for (const raw of [undefined, '', 'abc', '-1', '0']) {
      expect(historyMaxBytes(raw)).toBe(100 * 1024 * 1024);
    }
  });
});
