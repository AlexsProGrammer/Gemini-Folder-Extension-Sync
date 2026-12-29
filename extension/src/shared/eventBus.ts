/**
 * Private events between the content script modules. They share one bundle, so
 * they share this object. Events on `window` are visible to the Gemini page and
 * to other extensions running in it, so nothing internal is sent there.
 */
import type { FeatureSettings } from './storage';
import type { AccountChangeDetail, SyncStatusDetail } from './types';

export interface BusEvents {
  'gemini-workspace:sync-status': SyncStatusDetail;
  /** Carries no workspace data: ask `syncEngine.getUnresolvedConflict(accountId)`. */
  'gemini-workspace:sync-conflict': { accountId: string };
  'gemini-workspace:workspace-updated': { accountId: string };
  'gemini-workspace:account-changed': AccountChangeDetail;
  'gemini-workspace:vault-locked': { accountId: string };
  'gemini-workspace:account-state': { accountId: string };
  'gemini-projects:feature-settings-changed': FeatureSettings;
}

export const bus = new EventTarget();

export function emit<K extends keyof BusEvents>(name: K, detail: BusEvents[K]): void {
  bus.dispatchEvent(new CustomEvent(name, { detail }));
}

/** Returns an unsubscribe function. */
export function on<K extends keyof BusEvents>(
  name: K,
  handler: (detail: BusEvents[K]) => void
): () => void {
  const listener = (event: Event) => handler((event as CustomEvent<BusEvents[K]>).detail);
  bus.addEventListener(name, listener);
  return () => bus.removeEventListener(name, listener);
}
