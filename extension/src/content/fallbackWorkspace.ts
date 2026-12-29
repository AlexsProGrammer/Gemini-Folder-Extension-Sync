/**
 * Earlier versions could save data under `sha256("account_index_N")` when the
 * account was not recognized. This offers it to the account once confirmed.
 */
import { getFallbackAccountHash } from '../shared/account';
import { mergeWorkspaces } from '../shared/backup';
import {
  getLocalUiPrefsKey,
  getSyncMetaKey,
  getWorkspace,
  getWorkspaceInLock,
  getWorkspaceKey,
  hasWorkspace,
  saveWorkspace,
  withWorkspaceLock
} from '../shared/storage';
import { requestCancelPendingPush } from '../shared/syncClient';
import type { WorkspacePayload } from '../shared/types';
import { storageLocalGet, storageLocalRemove, storageLocalSet } from '../shared/webext';
import { SEED_PROMPTS } from './prompts/seeds';

function declinedKey(accountHash: string): string {
  return `gp_fallback_merge_declined_${accountHash}`;
}

/** Seeded prompts and unassigned pinned chats are not worth asking about. */
function hasUserData(workspace: WorkspacePayload): boolean {
  return (
    Object.keys(workspace.projects).length > 0 ||
    Object.values(workspace.chats ?? {}).some((chat) => chat.projectId) ||
    workspace.prompts.some(
      (prompt) => !SEED_PROMPTS.some((seed) => seed.title === prompt.title && seed.content === prompt.content)
    )
  );
}

/** The fallback workspace of this URL index that should be offered, or null. */
export async function findFallbackWorkspace(accountHash: string, accountIndex: string): Promise<string | null> {
  const fallbackHash = await getFallbackAccountHash(accountIndex);
  const key = declinedKey(accountHash);
  if ((await storageLocalGet<Record<string, unknown>>([key]))[key] === fallbackHash) return null;
  if (!(await hasWorkspace(fallbackHash))) return null;
  return hasUserData(await getWorkspace(fallbackHash)) ? fallbackHash : null;
}

export async function declineFallbackMerge(accountHash: string, fallbackHash: string): Promise<void> {
  await storageLocalSet({ [declinedKey(accountHash)]: fallbackHash });
}

/**
 * Adds what the account is missing from the fallback workspace. The old one is
 * removed only after the merged workspace was saved.
 */
export async function mergeFallbackWorkspace(accountHash: string, fallbackHash: string): Promise<void> {
  await withWorkspaceLock(fallbackHash, async () => {
    if (!(await hasWorkspace(fallbackHash))) return;
    const fallback = await getWorkspaceInLock(fallbackHash);
    await withWorkspaceLock(accountHash, async () => {
      const target = await getWorkspaceInLock(accountHash);
      await saveWorkspace(accountHash, mergeWorkspaces(target, fallback));
    });
    await requestCancelPendingPush(fallbackHash);
    await storageLocalRemove([
      getWorkspaceKey(fallbackHash),
      getSyncMetaKey(fallbackHash),
      getLocalUiPrefsKey(fallbackHash),
      `collapsed_folders_${fallbackHash}`,
      `gp_prompt_usage_${fallbackHash}`
    ]);
  });
}
