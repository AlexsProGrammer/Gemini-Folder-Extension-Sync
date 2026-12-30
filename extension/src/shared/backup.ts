import { parseWorkspace } from './schemas';
import { encryptTextWithPassphrase, SyncKey } from './crypto';
import {
  getWorkspaceKey,
  LEGACY_PROMPTS_KEY,
  LEGACY_GENERIC_PROMPTS_KEY,
  LEGACY_GENERIC_PROJECTS_KEY,
  STORAGE_KEY
} from './storage';
import { getRawIdentifierForHash } from './account';
import { isLocalVaultEnvelope, openWorkspaceEnvelope, type LocalVaultEnvelope } from './vault';
import { WorkspacePayload } from './types';
import { promptFingerprint } from './promptFingerprint';
import { emptyDeletionRecords } from './merge';
import { errorMessage, errorName, storageLocalGet, storageLocalSet } from './webext';
import { getWorkspaceInLock, markSyncDirty, saveWorkspace, withWorkspaceLock } from './storage';

const BACKUP_VERSION = 3;
/** Higher than `BACKUP_VERSION`, so older extension versions reject the file. */
const ENCRYPTED_BACKUP_VERSION = 4;
const ENCRYPTED_BACKUP_FORMAT = 'gp-backup-encrypted';
const WORKSPACE_KEY_PREFIX = 'workspace_';
const ACCOUNT_HASH_RE = /^[0-9a-f]{64}$/;

function isValidLegacyProjectsSnapshot(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  return Array.isArray((raw as Record<string, unknown>).projects);
}

function isValidLegacyPromptsSnapshot(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const prompts = (raw as Record<string, unknown>).prompts;
  return Boolean(prompts && typeof prompts === 'object');
}

export interface EncryptedBackupFile {
  version: number;
  format: typeof ENCRYPTED_BACKUP_FORMAT;
  iv: string;
  ciphertext: string;
}

export interface ImportResult {
  success: boolean;
  message: string;
  /** The file is encrypted: call again with its passphrase. */
  needsPassphrase?: boolean;
}

export interface BackupData {
  version: number;
  exportedAt: string;
  /** Account-partitioned workspaces keyed by SHA-256 account hash. */
  accounts?: Record<string, WorkspacePayload>;
  /** Locked vault envelopes whose account identity was unavailable at export. */
  lockedAccounts?: Record<string, LocalVaultEnvelope>;
  /** Legacy schema v1 snapshot kept for downgrade compatibility. */
  projects?: unknown;
  prompts?: unknown;
}

function buildFilename(): string {
  const date = new Date();
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return `gemini-workspace-backup-${yyyy}-${mm}-${dd}.json`;
}

/** The file's content. With a passphrase it is encrypted, otherwise readable. */
export async function createBackup(passphrase?: string): Promise<string> {
  const everything = await storageLocalGet<Record<string, unknown>>(null);

  const accounts: Record<string, WorkspacePayload> = {};
  const lockedAccounts: Record<string, LocalVaultEnvelope> = {};
  for (const [key, value] of Object.entries(everything)) {
    if (!key.startsWith(WORKSPACE_KEY_PREFIX)) continue;
    const accountHash = key.slice(WORKSPACE_KEY_PREFIX.length);
    // Skips the safety copies (`workspace_safety_*`).
    if (!ACCOUNT_HASH_RE.test(accountHash)) continue;

    if (!isLocalVaultEnvelope(value)) {
      // Legacy plaintext partition (not yet re-sealed): export directly.
      try {
        accounts[accountHash] = parseWorkspace(value);
      } catch {
        // Export raw so no user data is silently dropped; import re-validates.
        accounts[accountHash] = value as WorkspacePayload;
      }
      continue;
    }

    try {
      const rawIdentifier = await getRawIdentifierForHash(accountHash);
      if (!rawIdentifier) throw new Error('account identity unavailable');
      const opened = await openWorkspaceEnvelope(accountHash, rawIdentifier, value);
      if (!opened) throw new Error('empty partition');
      accounts[accountHash] = opened.payload;
    } catch {
      // The vault key could not be derived here; keep the opaque envelope so
      // the data is still restorable on a machine that owns the identity.
      lockedAccounts[accountHash] = value;
    }
  }

  const payload: BackupData = {
    version: BACKUP_VERSION,
    exportedAt: new Date().toISOString(),
    ...(Object.keys(accounts).length > 0 ? { accounts } : {}),
    ...(Object.keys(lockedAccounts).length > 0 ? { lockedAccounts } : {}),
    projects: everything[STORAGE_KEY] ?? everything[LEGACY_GENERIC_PROJECTS_KEY] ?? null,
    prompts: everything[LEGACY_PROMPTS_KEY] ?? everything[LEGACY_GENERIC_PROMPTS_KEY] ?? null
  };

  if (!passphrase) return JSON.stringify(payload, null, 2);
  const file: EncryptedBackupFile = {
    version: ENCRYPTED_BACKUP_VERSION,
    format: ENCRYPTED_BACKUP_FORMAT,
    ...(await encryptTextWithPassphrase(JSON.stringify(payload), passphrase))
  };
  return JSON.stringify(file);
}

export async function exportAllData(passphrase?: string): Promise<void> {
  const blob = new Blob([await createBackup(passphrase)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = buildFilename();
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function isEncryptedBackup(data: unknown): data is EncryptedBackupFile {
  const file = data as Partial<EncryptedBackupFile> | null;
  return (
    file?.format === ENCRYPTED_BACKUP_FORMAT &&
    file.version === ENCRYPTED_BACKUP_VERSION &&
    typeof file.iv === 'string' &&
    typeof file.ciphertext === 'string'
  );
}

function parseBackupData(data: BackupData | null): BackupData | null {
  if (!data || typeof data !== 'object') return null;
  if (typeof data.version !== 'number') return null;
  if (data.version > BACKUP_VERSION) return null;
  return data;
}

/**
 * Merges an imported workspace into an existing one without clobbering live
 * data: projects, prompts, tag metadata and chat entries already present in
 * the existing partition win; only missing entries are restored from the
 * backup. This makes a restore work even when the account partition exists
 * but its contents were deleted (the "delete all, then re-import" flow).
 * A restored entry counts as edited now, so an older deletion does not remove
 * it again at the next merge.
 */
export function mergeWorkspaces(existing: WorkspacePayload, imported: WorkspacePayload): WorkspacePayload {
  const now = Date.now();
  const deleted = emptyDeletionRecords();
  Object.assign(deleted.projects, existing.deleted?.projects);
  Object.assign(deleted.chats, existing.deleted?.chats);
  Object.assign(deleted.prompts, existing.deleted?.prompts);
  const restore = <T extends { updatedAt: number }>(records: Record<string, number>, id: string, item: T): T => {
    delete records[id];
    return { ...item, updatedAt: now };
  };

  const projects = { ...existing.projects };
  Object.entries(imported.projects).forEach(([id, project]) => {
    if (!projects[id]) projects[id] = restore(deleted.projects, id, project);
  });

  // Skip prompts the live workspace already has: matched by UUID or by
  // fingerprint (title + content hash) so a copy created on another device
  // with a different UUID does not duplicate the library on restore.
  const existingPromptIds = new Set(existing.prompts.map((prompt) => prompt.id));
  const existingPromptFingerprints = new Set(existing.prompts.map(promptFingerprint));
  const prompts = [...existing.prompts];
  imported.prompts.forEach((prompt) => {
    const fingerprint = promptFingerprint(prompt);
    if (existingPromptIds.has(prompt.id) || existingPromptFingerprints.has(fingerprint)) return;
    existingPromptFingerprints.add(fingerprint);
    prompts.push(restore(deleted.prompts, prompt.id, prompt));
  });

  const tagMeta = { ...(existing.tagMeta ?? {}) };
  Object.entries(imported.tagMeta ?? {}).forEach(([tag, meta]) => {
    if (!tagMeta[tag]) tagMeta[tag] = meta;
  });

  const chats = { ...(existing.chats ?? {}) };
  Object.entries(imported.chats ?? {}).forEach(([conversationId, chat]) => {
    if (!chats[conversationId]) chats[conversationId] = restore(deleted.chats, conversationId, chat);
  });

  return { ...existing, projects, prompts, tagMeta, chats, ...(existing.deleted ? { deleted } : {}) };
}

export async function importData(file: File, passphrase?: string): Promise<ImportResult> {
  try {
    let raw = JSON.parse(await file.text()) as unknown;
    if (isEncryptedBackup(raw)) {
      if (!passphrase) {
        return { success: false, needsPassphrase: true, message: 'This backup is encrypted. Enter its passphrase.' };
      }
      try {
        const key = await SyncKey.create(passphrase);
        raw = JSON.parse(await key.decryptText(raw.ciphertext, raw.iv)) as unknown;
      } catch {
        return {
          success: false,
          needsPassphrase: true,
          message: 'Could not open the backup: wrong passphrase or damaged file.'
        };
      }
    }
    const data = parseBackupData(raw as BackupData | null);
    if (!data) {
      return { success: false, message: 'Invalid backup file format.' };
    }

    const updates: Record<string, unknown> = {};
    let importedAccounts = 0;
    let mergedAccounts = 0;
    let skippedAccounts = 0;
    let restoredLocked = 0;
    let preservedExisting = 0;

    // Never clobber live encrypted partitions: restoring must not downgrade
    // an existing sealed vault back to plaintext or overwrite newer data.
    const candidateHashes = Object.keys({ ...(data.accounts ?? {}), ...(data.lockedAccounts ?? {}) })
      .filter((hash) => ACCOUNT_HASH_RE.test(hash));
    const existingWorkspaces = await storageLocalGet<Record<string, unknown>>(
      candidateHashes.map(getWorkspaceKey)
    );

    if (data.accounts && typeof data.accounts === 'object') {
      for (const [accountHash, workspace] of Object.entries(data.accounts)) {
        if (!ACCOUNT_HASH_RE.test(accountHash)) {
          skippedAccounts += 1;
          continue;
        }
        try {
          if (existingWorkspaces[getWorkspaceKey(accountHash)] === undefined) {
            const validated = parseWorkspace(workspace);
            if (await getRawIdentifierForHash(accountHash)) {
              await withWorkspaceLock(accountHash, () => saveWorkspace(accountHash, validated));
            } else {
              // This browser cannot derive the vault key yet: it is sealed and
              // uploaded the next time the account is open.
              await storageLocalSet({ [getWorkspaceKey(accountHash)]: validated });
              await markSyncDirty(accountHash, validated.version);
            }
            importedAccounts += 1;
            continue;
          }

          // The partition already exists on disk. Restoring must never
          // downgrade a sealed vault to plaintext or clobber newer entries,
          // but it also must not silently skip the backup (that made the
          // "delete all data, then re-import" flow a no-op). Merge instead:
          // open the live partition and add every entry the backup has that
          // the live workspace is missing.
          const imported = parseWorkspace(workspace);
          await withWorkspaceLock(accountHash, async () => {
            const existing = await getWorkspaceInLock(accountHash);
            await saveWorkspace(accountHash, mergeWorkspaces(existing, imported));
          });
          mergedAccounts += 1;
        } catch (error) {
          if (errorName(error) === 'VaultLockedError') {
            // The partition cannot be opened in this context (identity
            // unavailable); leave it untouched rather than skip-or-clobber.
            preservedExisting += 1;
          } else {
            console.warn('[Backup] merge into existing partition failed', errorMessage(error));
            skippedAccounts += 1;
          }
        }
      }
    }

    if (data.lockedAccounts && typeof data.lockedAccounts === 'object') {
      Object.entries(data.lockedAccounts).forEach(([accountHash, envelope]) => {
        if (
          isLocalVaultEnvelope(envelope) &&
          ACCOUNT_HASH_RE.test(accountHash) &&
          existingWorkspaces[getWorkspaceKey(accountHash)] === undefined
        ) {
          updates[getWorkspaceKey(accountHash)] = envelope;
          restoredLocked += 1;
        }
      });
    }

    if (isValidLegacyProjectsSnapshot(data.projects)) {
      updates[STORAGE_KEY] = data.projects;
    }
    if (isValidLegacyPromptsSnapshot(data.prompts)) {
      updates[LEGACY_PROMPTS_KEY] = data.prompts;
    }

    if (!Object.keys(updates).length && importedAccounts === 0 && mergedAccounts === 0 && restoredLocked === 0) {
      return { success: false, message: 'No restorable data found in backup file.' };
    }

    await storageLocalSet(updates);

    const parts: string[] = [];
    if (importedAccounts > 0) {
      parts.push(`${importedAccounts} account workspace${importedAccounts === 1 ? '' : 's'}`);
    }
    if (mergedAccounts > 0) {
      parts.push(`${mergedAccounts} account workspace${mergedAccounts === 1 ? '' : 's'} merged into existing data`);
    }
    if (restoredLocked > 0) {
      parts.push(`${restoredLocked} locked envelope${restoredLocked === 1 ? '' : 's'}`);
    }
    if (preservedExisting > 0) {
      parts.push(`${preservedExisting} kept (already present)`);
    }
    if (skippedAccounts > 0) {
      parts.push(`${skippedAccounts} skipped (invalid)`);
    }
    if (updates[STORAGE_KEY] !== undefined) {
      parts.push('legacy projects');
    }
    if (updates[LEGACY_PROMPTS_KEY] !== undefined) {
      parts.push('legacy prompts');
    }

    const summary = parts.length > 0 ? ` Restored: ${parts.join(', ')}.` : '';
    return {
      success: true,
      message: data.exportedAt
        ? `Restore completed. Backup timestamp: ${data.exportedAt}.${summary}`
        : `Restore completed.${summary}`
    };
  } catch (error) {
    console.error('[Backup] import failed', error);
    return { success: false, message: 'Failed to read or parse the backup file.' };
  }
}

export function triggerImport(onComplete?: (result: ImportResult, file: File) => void): void {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.json,application/json';
  input.onchange = async () => {
    const file = input.files?.[0];
    if (!file) return;
    const result = await importData(file);
    onComplete?.(result, file);
  };
  input.click();
}
