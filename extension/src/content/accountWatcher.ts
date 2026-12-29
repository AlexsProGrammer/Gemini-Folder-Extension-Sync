import { getAccountIndex, resolveAccount, type AccountResolution } from '../shared/account';
import { subscribePageChanges } from './dom/pageObserver';
import { onSpaNavigation } from './dom/spaNavigation';
import { emit } from '../shared/eventBus';
import type { AccountChangeDetail } from '../shared/types';

export type { AccountChangeDetail };

export const ACCOUNT_CHANGED_EVENT = 'gemini-workspace:account-changed';
/** Fired when the certainty about the active account changes. */
export const ACCOUNT_STATE_EVENT = 'gemini-workspace:account-state';

const REEVALUATE_DELAY_MS = 500;

export type AccountState = AccountResolution['state'];

let currentHash: string | null = null;
let currentState: AccountState = 'unknown';
/** The account the button confirmed at this URL index during this page load. */
let seen: { index: string; hash: string } | null = null;
/** Remembered accounts the user confirmed by hand during this page load. */
const userConfirmed = new Set<string>();
let hasResolved = false;
let initialized = false;
let unsubscribeProfile: (() => void) | null = null;
let reevaluateTimer: number | null = null;

export function getActiveAccountHash(): string | null {
  return currentHash;
}

export function getAccountState(): AccountState {
  return currentState;
}

/** True when the active account is certain enough to contact the server. */
export function isAccountConfirmed(accountHash: string): boolean {
  if (!accountHash || accountHash !== currentHash) return false;
  return currentState === 'confirmed' || (currentState === 'remembered' && userConfirmed.has(accountHash));
}

export function confirmRememberedAccount(): void {
  if (currentState !== 'remembered' || !currentHash) return;
  userConfirmed.add(currentHash);
  emit(ACCOUNT_STATE_EVENT, { accountId: currentHash });
}

function dispatchAccountChanged(previousHash: string | null, newHash: string): void {
  emit(ACCOUNT_CHANGED_EVENT, { previousHash, newHash });
}

function stopProfileObserver(): void {
  unsubscribeProfile?.();
  unsubscribeProfile = null;
}

export async function resolveActiveAccountHash(): Promise<string> {
  const resolution = await resolveAccount();
  const { hash } = resolution;
  const index = getAccountIndex();
  let state: AccountState = resolution.state;
  if (state === 'confirmed') {
    seen = { index, hash };
  } else if (state === 'remembered' && seen?.index === index && seen.hash === hash) {
    // The button was hidden again (collapsed layout); the account cannot
    // change without a navigation to another index or a reload.
    state = 'confirmed';
  }
  if (state === 'confirmed') stopProfileObserver();
  else observeProfileContainers();

  const previous = currentHash;
  const stateChanged = state !== currentState || hash !== previous;
  currentHash = hash;
  currentState = state;
  if (hash !== previous && hasResolved) {
    dispatchAccountChanged(previous, hash);
  }
  hasResolved = true;
  if (stateChanged) emit(ACCOUNT_STATE_EVENT, { accountId: hash });
  return hash;
}

function reevaluate(): void {
  void resolveActiveAccountHash().catch((error) =>
    console.warn('[gemini-projects] account re-evaluation failed', error)
  );
}

function scheduleReevaluate(): void {
  if (reevaluateTimer !== null) return;
  reevaluateTimer = window.setTimeout(() => {
    reevaluateTimer = null;
    reevaluate();
  }, REEVALUATE_DELAY_MS);
}

/** Watches the page until the account button has confirmed the account. */
function observeProfileContainers(): void {
  if (unsubscribeProfile || !initialized) return;
  unsubscribeProfile = subscribePageChanges(reevaluate, REEVALUATE_DELAY_MS);
}

export function initAccountWatcher(): void {
  if (initialized) return;
  initialized = true;

  onSpaNavigation(() => scheduleReevaluate());
  window.addEventListener('focus', () => scheduleReevaluate());
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      scheduleReevaluate();
    }
  });
  observeProfileContainers();
  void resolveActiveAccountHash().catch((error) =>
    console.warn('[gemini-projects] initial account resolution failed', error)
  );
}