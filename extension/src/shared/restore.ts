/**
 * "Restore an earlier version". The server cannot do this alone: devices compare
 * the version number inside the encrypted data. So an earlier version is
 * downloaded, given a new number and uploaded like any other change.
 */
import { SyncKey } from './crypto';
import { restoreEarlierVersion, saveSyncBase, syncKdfStore } from './storage';
import {
  requestCancelPendingPush,
  requestHistoryList,
  requestHistoryVersion,
  requestRemotePull,
  requestRemotePush
} from './syncClient';
import { errorName } from './webext';
import type { EncryptedSyncEnvelope, SyncConfig, SyncHistoryBlob, SyncHistoryEntry } from './types';

/** The passphrase given does not open this version. */
export class WrongPassphraseError extends Error {
  constructor() {
    super('This passphrase does not open the version.');
    this.name = 'WrongPassphraseError';
  }
}

export async function listVersions(config: SyncConfig, accountHash: string): Promise<SyncHistoryEntry[]> {
  const response = await requestHistoryList(config, accountHash);
  if (response.success && 'data' in response) return response.data;
  if (!response.success && response.error === 'not_found') {
    throw new Error('This server keeps no history. Update the backend (0.3.0 or newer) and its nginx config.');
  }
  throw new Error((!response.success && response.message) || 'Could not read the history.');
}

async function downloadVersion(config: SyncConfig, accountHash: string, id: number): Promise<SyncHistoryBlob> {
  const response = await requestHistoryVersion(config, accountHash, id);
  if (response.success && 'data' in response) return response.data;
  if (!response.success && response.error === 'not_found') {
    throw new Error('That version is no longer on the server. Load the list again.');
  }
  throw new Error((!response.success && response.message) || 'Could not download the version.');
}

/** Downloads and decrypts one version. Nothing is changed. */
export async function openVersion(config: SyncConfig, accountHash: string, id: number, passphrase: string) {
  const blob = await downloadVersion(config, accountHash, id);
  // No store: an old salt must not replace the one the account writes with.
  const key = await SyncKey.create(passphrase, accountHash);
  try {
    return await key.decrypt(blob.ciphertext, blob.iv);
  } catch (error) {
    if (errorName(error) === 'OperationError') throw new WrongPassphraseError();
    throw error;
  }
}

export type RestoreResult = { uploaded: true } | { uploaded: false; reason: string };

/**
 * Saves `earlier` as the newest version and uploads it. `passphrase` is the
 * current one; nothing is changed unless it opens the server's current data.
 */
export async function restoreVersion(
  config: SyncConfig,
  accountHash: string,
  earlier: Awaited<ReturnType<typeof openVersion>>,
  passphrase: string
): Promise<RestoreResult> {
  await requestCancelPendingPush(accountHash);
  const pulled = await requestRemotePull(config, accountHash);
  if (!pulled.success && pulled.error !== 'not_found') {
    throw new Error(pulled.message || `Server request failed (${pulled.error}).`);
  }
  const row = pulled.success && 'data' in pulled ? pulled.data : null;
  const key = await SyncKey.create(passphrase, accountHash, syncKdfStore(accountHash));
  let server: Awaited<ReturnType<typeof openVersion>> | null = null;
  if (row) {
    try {
      server = await key.decrypt(row.ciphertext, row.iv);
    } catch (error) {
      if (errorName(error) !== 'OperationError') throw error;
      throw new Error(
        'Your passphrase does not open the current data on the server. Enter the current one under Encryption and press "Save & sync".'
      );
    }
  }

  const restored = await restoreEarlierVersion(accountHash, earlier, server);
  const envelope: EncryptedSyncEnvelope = {
    ...(await key.encrypt(restored)),
    version: restored.version,
    updatedAt: restored.updatedAt,
    baseVersion: row?.version ?? 0
  };
  const response = await requestRemotePush(config, accountHash, envelope);
  if (!response.success) {
    return { uploaded: false, reason: response.message || `Upload failed (${response.error}).` };
  }
  await saveSyncBase(accountHash, restored);
  return { uploaded: true };
}
