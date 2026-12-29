/**
 * Encrypts the server data of one or more accounts again under a new
 * passphrase. The caller saves the passphrase only when this succeeds.
 */
import { SyncKey, type KdfParams } from './crypto';
import { saveSyncKdf } from './storage';
import { requestCancelPendingPush, requestRemotePull, requestRemotePush } from './syncClient';
import type { EncryptedSyncEnvelope, RemoteSyncBlob, SyncConfig, WorkspacePayload } from './types';

interface Prepared {
  accountHash: string;
  workspace: WorkspacePayload;
  row: RemoteSyncBlob;
  oldKey: SyncKey;
}

async function download(config: SyncConfig, accountHash: string) {
  const response = await requestRemotePull(config, accountHash);
  if (response.success) return 'data' in response ? response.data : null;
  if (response.error === 'not_found') return null;
  throw Object.assign(new Error(response.message || `Server request failed (${response.error}).`), {
    kind: response.error
  });
}

/** Writes the workspace as the version after `baseVersion`. */
async function upload(
  config: SyncConfig,
  accountHash: string,
  key: SyncKey,
  workspace: WorkspacePayload,
  baseVersion: number
): Promise<void> {
  const next: WorkspacePayload = { ...workspace, version: baseVersion + 1, updatedAt: Date.now() };
  const envelope: EncryptedSyncEnvelope = {
    ...(await key.encrypt(next)),
    version: next.version,
    updatedAt: next.updatedAt,
    baseVersion
  };
  const response = await requestRemotePush(config, accountHash, envelope, { keepMeta: true });
  if (response.success) return;
  // The server may have stored it although the answer got lost.
  const stored = await download(config, accountHash).catch(() => null);
  if (stored?.ciphertext === envelope.ciphertext) return;
  throw new Error(
    response.error === 'conflict'
      ? 'Another device saved at the same time. Try again.'
      : response.message || `Upload failed (${response.error}).`
  );
}

/**
 * `required` is the account that has to open with the old passphrase; other
 * accounts that do not are left as they are. With `proofNeeded` (no stored
 * passphrase to compare with) at least one account has to open. Returns the
 * number of accounts encrypted again.
 */
export async function changePassphrase(
  config: SyncConfig,
  accounts: string[],
  required: string | undefined,
  oldPassphrase: string,
  newPassphrase: string,
  proofNeeded = false
): Promise<number> {
  const prepared: Prepared[] = [];
  let opened = 0;

  for (const accountHash of accounts) {
    await requestCancelPendingPush(accountHash);
    let row: RemoteSyncBlob | null;
    try {
      row = await download(config, accountHash);
    } catch (error) {
      // The API key is not bound to this account, so it has no data here.
      if (accountHash !== required && (error as { kind?: string }).kind === 'forbidden') continue;
      throw error;
    }
    if (!row) continue;

    const oldKey = await SyncKey.create(oldPassphrase, accountHash);
    if (await oldKey.verifies(row.ciphertext, row.iv)) {
      opened += 1;
      prepared.push({ accountHash, row, oldKey, workspace: await oldKey.decrypt(row.ciphertext, row.iv) });
    } else if (await (await SyncKey.create(newPassphrase, accountHash)).verifies(row.ciphertext, row.iv)) {
      // Already changed on another device.
      opened += 1;
    } else if (accountHash === required) {
      throw new Error('The current passphrase does not open the data on the server.');
    }
  }
  if (proofNeeded && opened === 0) {
    throw new Error('There is no server data to check the current passphrase with. Use "Save & sync" instead.');
  }

  const done: Array<Prepared & { params: KdfParams }> = [];
  try {
    for (const item of prepared) {
      // Without a store the new key gets a new random salt.
      const key = await SyncKey.create(newPassphrase, item.accountHash);
      await upload(config, item.accountHash, key, item.workspace, item.row.version);
      done.push({ ...item, params: key.kdfParams! });
    }
  } catch (error) {
    for (const item of done) {
      await upload(config, item.accountHash, item.oldKey, item.workspace, item.row.version + 1).catch((restore) =>
        console.warn('[gemini-projects] could not restore the old passphrase', item.accountHash.slice(0, 8), restore)
      );
    }
    throw error;
  }

  for (const item of done) await saveSyncKdf(item.accountHash, item.params);
  return done.length;
}
