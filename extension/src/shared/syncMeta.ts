/**
 * Pure state transitions of `sync_meta_${accountHash}`. The background script
 * is the only regular writer of that key; see `SYNC_META_UPDATE`.
 */
import type { SyncMeta, SyncMetaUpdate } from './types';

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function build(lastSyncedVersion: number, dirty: boolean, localVersion?: number, etag?: string): SyncMeta {
  return {
    lastSyncedVersion,
    dirty,
    ...(etag ? { etag } : {}),
    ...(localVersion !== undefined ? { localVersion } : {})
  };
}

export function normalizeSyncMeta(raw: unknown): SyncMeta {
  const candidate = raw && typeof raw === 'object' ? (raw as Partial<SyncMeta>) : {};
  return build(
    finite(candidate.lastSyncedVersion) ?? 0,
    candidate.dirty === true,
    finite(candidate.localVersion),
    typeof candidate.etag === 'string' ? candidate.etag : undefined
  );
}

export function applySyncMetaUpdate(current: SyncMeta, update: SyncMetaUpdate): SyncMeta {
  switch (update.op) {
    case 'markDirty':
      return build(
        current.lastSyncedVersion,
        true,
        finite(update.localVersion) ?? current.localVersion,
        current.etag
      );
    case 'pushed': {
      const { pushedVersion } = update;
      const currentVersion = finite(update.currentVersion);
      const local = currentVersion ?? current.localVersion;
      // An edit made while the push was running keeps the workspace dirty.
      const stillDirty = local !== undefined ? local > pushedVersion : current.dirty;
      return build(
        Math.max(current.lastSyncedVersion, pushedVersion),
        stillDirty,
        currentVersion ?? (local !== undefined ? Math.max(local, pushedVersion) : undefined),
        update.etag ?? (!stillDirty ? current.etag : undefined)
      );
    }
    case 'adopted':
      return build(update.version, false, finite(update.localVersion) ?? update.version, update.etag);
    case 'reset':
      return build(update.lastSyncedVersion, true, finite(update.localVersion) ?? current.localVersion);
  }
}
