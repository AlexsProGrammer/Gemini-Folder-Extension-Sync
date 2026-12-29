import { isCurrentFormat, PayloadTooLargeError, SyncKey } from './crypto';
import {
  debugLog,
  debugWarn,
  getSyncBase,
  getSyncConfig,
  getSyncKdf,
  getSyncMeta,
  getWorkspace,
  getWorkspaceInLock,
  hasWorkspace,
  putWorkspace,
  reconcileSyncMetaAfterPush,
  removeSyncBase,
  saveSafetyCopyInLock,
  saveSyncBase,
  syncKdfStore,
  updateSyncMeta,
  withWorkspaceLock
} from './storage';
import { hasSameContent, mergeWorkspaces, type MergePreference } from './merge';
import { emit } from './eventBus';
import {
  requestCancelPendingPush,
  requestEnqueuedPush,
  requestFlushPendingPushes,
  requestRemotePull,
  requestRemotePush
} from './syncClient';
import { errorMessage, errorName, runtimeSendMessage } from './webext';
import type {
  EncryptedSyncEnvelope,
  SyncBase,
  SyncConflictDetail,
  SyncErrorKind,
  SyncMeta,
  SyncResolution,
  SyncStatus,
  SyncStatusDetail,
  WorkspacePayload
} from './types';

export const SYNC_STATUS_EVENT = 'gemini-workspace:sync-status';
export const SYNC_CONFLICT_EVENT = 'gemini-workspace:sync-conflict';
export const WORKSPACE_UPDATED_EVENT = 'gemini-workspace:workspace-updated';

/** Coalesces rapid local modifications into a single remote push. */
const PUSH_DEBOUNCE_MS = 750;

function isOnline(): boolean {
  if (typeof navigator === 'undefined') return true;
  return navigator.onLine !== false;
}

/**
 * True when a workspace payload carries no user-visible content at all
 * (no projects/folders, no chat assignments, no prompts). Sidebar prefs and
 * tag colors alone do not count as content.
 */
function workspaceHasContent(state: WorkspacePayload): boolean {
  return (
    Object.keys(state.projects ?? {}).length > 0 ||
    Object.keys(state.chats ?? {}).length > 0 ||
    (state.prompts ?? []).length > 0
  );
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  if (value && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) {
        sorted[key] = canonicalizeValue(entry);
      }
    }
    return sorted;
  }
  return value;
}

function areWorkspacesEquivalent(a: WorkspacePayload, b: WorkspacePayload): boolean {
  const normalize = (w: WorkspacePayload) => ({
    accountId: w.accountId,
    version: w.version,
    updatedAt: w.updatedAt,
    projects: w.projects ?? {},
    prompts: w.prompts ?? [],
    tagMeta: w.tagMeta ?? {},
    chats: w.chats ?? {},
    deleted: w.deleted ?? {}
  });
  return (
    JSON.stringify(canonicalizeValue(normalize(a))) ===
    JSON.stringify(canonicalizeValue(normalize(b)))
  );
}

const AUTH_CIRCUIT_BREAKER_ERRORS = new Set<SyncErrorKind>([
  'unauthorized',
  'forbidden',
  'permission_denied',
  'permission_pattern_rejected',
  'insecure_url',
  'decryption_failed'
]);

const TRANSIENT_PUSH_ERRORS = new Set<SyncErrorKind>([
  'network_error',
  'timeout',
  'server_error',
  'rate_limited'
]);

const MAX_PUSH_RETRIES = 3;
/** Automatic merges in a row without a successful push before the user is asked. */
const MAX_AUTO_MERGES = 3;

function formatSyncErrorMessage(error: SyncErrorKind, status?: number, message?: string): string {
  switch (error) {
    case 'unauthorized':
      return 'Invalid API key (401). Re-enter your key in sync settings.';
    case 'forbidden':
      return 'API key is not authorized for this account (403). Check the key binding on the server.';
    case 'permission_denied':
      return message ?? 'Host permission for sync server is not granted. Open Sync settings to grant access.';
    case 'permission_pattern_rejected':
      return message ?? 'The browser rejected the host permission pattern for the sync server.';
    case 'insecure_url':
      return message ?? 'The sync server must use https://.';
    case 'rate_limited':
      return message ?? 'Rate limited by sync server (429).';
    case 'payload_too_large':
      return message ?? 'Sync payload exceeds server size limit (413).';
    case 'server_error':
      return message ?? `Sync server error (${status ?? 500}).`;
    case 'timeout':
      return message ?? 'Sync server request timed out.';
    case 'decryption_failed':
      return 'Wrong encryption passphrase — update it in Sync settings.';
    case 'network_error':
      return message ?? 'Server unreachable.';
    default:
      return message ?? `Sync failed (${error}).`;
  }
}

/** What a debug log needs from a server response, without serializing the payload. */
function summarizeResponse(response: {
  success: boolean;
  error?: string;
  status?: number;
  data?: unknown;
  serverState?: { ciphertext: string };
}): { success: boolean; error?: string; status?: number; payloadSize?: number } {
  const blob = (response.data ?? response.serverState) as { ciphertext?: string } | undefined;
  return {
    success: response.success,
    error: response.error,
    status: response.status,
    payloadSize: blob?.ciphertext?.length
  };
}

export class SyncEngine {
  /** Ephemeral passphrase keys, per account hash. Never persisted. */
  private keys = new Map<string, SyncKey>();
  private statuses = new Map<string, SyncStatus>();
  private statusMessages = new Map<string, string>();
  private pausedAccounts = new Set<string>();
  /** Versions a server answer confirmed during this session, per account. */
  private confirmedVersions = new Map<string, number>();
  private unresolvedConflicts = new Map<string, SyncConflictDetail>();
  private autoMerges = new Map<string, number>();
  private stopped = false;
  private pushTimers = new Map<string, number>();
  private pushRetryTimers = new Map<string, number>();
  private pushRetryAttempts = new Map<string, number>();
  private inFlightPushes = new Map<string, Promise<void>>();
  private pendingRepush = new Set<string>();
  private enqueueSeq = new Map<string, number>();
  private activeEnqueueSeqs = new Map<string, Set<number>>();
  private pendingEncryptDispatches = new Set<Promise<void>>();
  private activeEnqueuePromises = new Set<Promise<void>>();
  /** Ends the debounce wait of a snapshot that is not yet encrypted. */
  private debounceWakers = new Map<string, () => void>();
  private inFlightPulls = new Map<string, Promise<void>>();
  private online = isOnline();
  private accountGate: (accountHash: string) => boolean = () => true;

  /** Ends all sync work of this page for good, e.g. after all data was deleted. */
  stop(): void {
    this.stopped = true;
    this.keys.clear();
    this.pendingRepush.clear();
    const accounts = new Set([...this.pushTimers.keys(), ...this.pushRetryTimers.keys(), ...this.debounceWakers.keys()]);
    accounts.forEach((accountHash) => this.cancelScheduledPush(accountHash));
  }

  /** Drops every push of this page that has not been sent yet. */
  private cancelScheduledPush(accountHash: string): void {
    this.enqueueSeq.set(accountHash, (this.enqueueSeq.get(accountHash) ?? 0) + 1);
    const timer = this.pushTimers.get(accountHash);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      this.pushTimers.delete(accountHash);
    }
    this.clearPushRetryTimer(accountHash);
    this.pendingRepush.delete(accountHash);
    this.cancelWaitingSnapshot(accountHash);
  }

  /** No request is made for an account the gate rejects. */
  setAccountGate(gate: (accountHash: string) => boolean): void {
    this.accountGate = gate;
  }

  /** Shows in this tab only that sync waits for the account to be confirmed. */
  showAccountUnconfirmed(accountHash: string): void {
    this.setStatus(accountHash, 'locked', 'Account not confirmed — sync is paused.', false);
  }

  /** A status another tab reported, delivered by the background script. */
  applyRemoteStatus(detail: SyncStatusDetail): void {
    if (!detail?.accountId || !detail.status || !this.accountGate(detail.accountId)) return;
    this.statuses.set(detail.accountId, detail.status);
    if (detail.message) {
      this.statusMessages.set(detail.accountId, detail.message);
    } else {
      this.statusMessages.delete(detail.accountId);
    }
    emit(SYNC_STATUS_EVENT, detail);
  }

  private withSyncLock<T>(
    accountHash: string,
    ifAvailable: boolean,
    fn: () => Promise<T>
  ): Promise<T | undefined> {
    const lockManager = typeof navigator !== 'undefined' ? navigator.locks : undefined;
    if (!lockManager || typeof lockManager.request !== 'function') {
      return fn();
    }
    return lockManager.request(
      `gp_sync_${accountHash}`,
      { ifAvailable },
      (lock) => {
        if (!lock) return undefined;
        return fn();
      }
    ) as Promise<T | undefined>;
  }

  /**
   * Holds the account's passphrase key in transient memory only. The AES keys
   * are derived when data is first read or written.
   */
  async setPassphrase(accountId: string, passphrase: string): Promise<boolean> {
    if (this.stopped) return false;
    try {
      const key = await SyncKey.create(passphrase, accountId, syncKdfStore(accountId));
      this.keys.set(accountId, key);
      this.clearCircuitBreaker(accountId);
      return true;
    } catch (error) {
      console.warn('[gemini-projects] key derivation failed', error);
      return false;
    }
  }

  /** Drops the ephemeral key so the plaintext-equivalent secret becomes garbage-collectable. */
  clearPassphrase(accountId: string): void {
    this.keys.delete(accountId);
  }

  clearCircuitBreaker(accountId: string): void {
    this.pausedAccounts.delete(accountId);
    this.pushRetryAttempts.delete(accountId);
    this.clearPushRetryTimer(accountId);
  }

  hasKey(accountId: string): boolean {
    return this.keys.has(accountId);
  }

  setLockedState(accountHash: string): void {
    if (!accountHash || this.keys.has(accountHash)) return;
    this.setStatus(accountHash, 'locked', 'Sync is locked — click to enter your encryption passphrase.');
  }

  getSyncStatus(accountId: string): SyncStatus {
    return this.statuses.get(accountId) ?? 'idle';
  }

  getSyncStatusMessage(accountId: string): string | undefined {
    return this.statusMessages.get(accountId);
  }

  getUnresolvedConflict(accountId: string): SyncConflictDetail | undefined {
    return this.unresolvedConflicts.get(accountId);
  }

  /**
   * Reconciles a tab stuck in `'syncing'` (e.g. after its push was superseded
   * by another tab that subsequently closed, or by a background-recovered push)
   * once `sync_meta_${accountHash}` records a clean committed state.
   */
  reconcileExternalSyncMeta(accountHash: string, meta: Partial<SyncMeta>): void {
    if (!accountHash) return;
    if (this.getSyncStatus(accountHash) !== 'syncing') return;
    if (
      this.inFlightPushes.has(accountHash) ||
      this.inFlightPulls.has(accountHash) ||
      (this.activeEnqueueSeqs.get(accountHash)?.size ?? 0) > 0 ||
      this.pushTimers.has(accountHash)
    ) {
      return;
    }
    const lastSynced =
      typeof meta.lastSyncedVersion === 'number' && Number.isFinite(meta.lastSyncedVersion)
        ? meta.lastSyncedVersion
        : 0;
    const localVersion =
      typeof meta.localVersion === 'number' && Number.isFinite(meta.localVersion)
        ? meta.localVersion
        : undefined;
    if (meta.dirty === false && lastSynced > 0 && (localVersion === undefined || lastSynced >= localVersion)) {
      this.setStatus(accountHash, 'synced');
    }
  }

  /** Updates connectivity state; going offline freezes all pending network work. */
  setOnlineState(isConnected: boolean): void {
    this.online = isConnected;
    if (isConnected) return;
    this.statuses.forEach((status, accountId) => {
      if (status !== 'conflict') {
        this.setStatus(accountId, 'offline');
      }
    });
  }

  /**
   * Debounced push entry point: every local workspace save funnels through
   * here; rapid modifications within 750ms coalesce into a single remote push
   * owned by the background worker so tab-close does not drop the edit.
   */
  schedulePush(accountHash: string, snapshot?: WorkspacePayload): void {
    if (this.stopped || !accountHash || this.pausedAccounts.has(accountHash)) return;
    if (!this.keys.has(accountHash) || !this.accountGate(accountHash)) {
      return;
    }

    this.clearPushRetryTimer(accountHash);
    this.pushRetryAttempts.delete(accountHash);

    const existingTimer = this.pushTimers.get(accountHash);
    if (existingTimer !== undefined) {
      window.clearTimeout(existingTimer);
      this.pushTimers.delete(accountHash);
    }

    if (snapshot && this.keys.has(accountHash) && this.online) {
      void this.enqueueSnapshotPush(accountHash, snapshot, PUSH_DEBOUNCE_MS);
      return;
    }

    const timer = window.setTimeout(() => {
      this.pushTimers.delete(accountHash);
      void this.executePush(accountHash);
    }, PUSH_DEBOUNCE_MS);
    this.pushTimers.set(accountHash, timer);
  }

  /** Immediately executes a push for the given account (canceling any pending debounce/retry timers). */
  async pushNow(accountHash: string): Promise<void> {
    if (!accountHash) return;
    this.cancelWaitingSnapshot(accountHash);
    const existingTimer = this.pushTimers.get(accountHash);
    if (existingTimer !== undefined) {
      window.clearTimeout(existingTimer);
      this.pushTimers.delete(accountHash);
    }
    this.clearPushRetryTimer(accountHash);
    await this.executePush(accountHash);
  }

  /** Schedules a push if local dirty edits remain unsynced and the account is not paused/conflicted. */
  async pushIfDirty(accountHash: string): Promise<void> {
    if (!accountHash || !this.online || !this.keys.has(accountHash) || this.pausedAccounts.has(accountHash)) {
      return;
    }
    const status = this.getSyncStatus(accountHash);
    if (status === 'conflict' || status === 'error') return;
    const meta = await getSyncMeta(accountHash);
    if (meta.dirty) {
      this.schedulePush(accountHash);
    }
  }

  private clearPushRetryTimer(accountHash: string): void {
    const timer = this.pushRetryTimers.get(accountHash);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      this.pushRetryTimers.delete(accountHash);
    }
  }

  private schedulePushRetry(accountHash: string, retryAfterSeconds?: number): void {
    if (!this.online || this.pausedAccounts.has(accountHash)) return;
    const attempt = this.pushRetryAttempts.get(accountHash) ?? 0;
    if (attempt >= MAX_PUSH_RETRIES) return;

    this.pushRetryAttempts.set(accountHash, attempt + 1);
    const backoffMs = Math.min(60_000, 2000 * (2 ** attempt));
    const delayMs = retryAfterSeconds !== undefined
      ? Math.min(120_000, Math.max(backoffMs, retryAfterSeconds * 1000))
      : backoffMs;

    this.clearPushRetryTimer(accountHash);
    const timer = window.setTimeout(() => {
      this.pushRetryTimers.delete(accountHash);
      void this.executePush(accountHash);
    }, delayMs);
    this.pushRetryTimers.set(accountHash, timer);
  }

  /**
   * Executes every pending debounced push immediately. Mobile browsers freeze
   * or discard page timers when the tab is backgrounded, so the pagehide /
   * visibilitychange handlers flush here instead of losing the last edits.
   */
  async flushPendingPushes(): Promise<void> {
    // Dispatch background flush synchronously before any await so unloading tabs
    // signal background.ts to drain already-enqueued encrypted envelopes.
    void requestFlushPendingPushes();

    // Snapshots still waiting out their debounce are encrypted right away.
    Array.from(this.debounceWakers.values()).forEach((wake) => wake());

    // Wait for any in-flight snapshot encryption to dispatch SYNC_ENQUEUE_PUSH
    // (e.g. immediately after backup importData() -> saveWorkspace()), then
    // trigger a second flush so background.ts drains those immediately too.
    if (this.pendingEncryptDispatches.size > 0) {
      await Promise.all(Array.from(this.pendingEncryptDispatches));
      await requestFlushPendingPushes();
    }

    const pending = Array.from(this.pushTimers.keys());
    this.pushTimers.forEach((timer) => window.clearTimeout(timer));
    this.pushTimers.clear();
    const tasks = pending.map((accountHash) => this.executePush(accountHash));
    await Promise.all([
      ...tasks,
      ...Array.from(this.inFlightPushes.values()),
      ...Array.from(this.activeEnqueuePromises)
    ]);
  }

  /** Resolves after the debounce, or as soon as the wait is woken. */
  private waitForDebounce(accountHash: string, delayMs: number): Promise<void> {
    this.debounceWakers.get(accountHash)?.();
    return new Promise((resolve) => {
      const wake = () => {
        window.clearTimeout(timer);
        if (this.debounceWakers.get(accountHash) === wake) {
          this.debounceWakers.delete(accountHash);
        }
        resolve();
      };
      const timer = window.setTimeout(wake, delayMs);
      this.debounceWakers.set(accountHash, wake);
    });
  }

  /** Drops a snapshot that has not been encrypted yet; a direct push replaces it. */
  private cancelWaitingSnapshot(accountHash: string): void {
    const wake = this.debounceWakers.get(accountHash);
    if (!wake) return;
    this.enqueueSeq.set(accountHash, (this.enqueueSeq.get(accountHash) ?? 0) + 1);
    wake();
  }

  private async executePush(accountHash: string): Promise<void> {
    // The workspace stays marked dirty and is pushed once confirmed.
    if (!this.accountGate(accountHash)) return;
    const inFlight = this.inFlightPushes.get(accountHash);
    if (inFlight) {
      // A push is already running; coalesce this trigger into a follow-up.
      this.pendingRepush.add(accountHash);
      return;
    }

    const task = this.withSyncLock(accountHash, false, () => this.runPush(accountHash))
      .then(() => undefined)
      .finally(() => {
        this.inFlightPushes.delete(accountHash);
        if (this.pendingRepush.delete(accountHash)) {
          this.schedulePush(accountHash);
        }
      });
    this.inFlightPushes.set(accountHash, task);
    await task;
  }

  private handleErrorOutcome(
    accountHash: string,
    error: SyncErrorKind,
    status?: number,
    message?: string,
    retryAfterSeconds?: number,
    isPush = false
  ): void {
    const formatted = formatSyncErrorMessage(error, status, message);
    if (AUTH_CIRCUIT_BREAKER_ERRORS.has(error)) {
      this.pausedAccounts.add(accountHash);
      this.setStatus(accountHash, 'error', formatted);
      return;
    }
    if (isPush && TRANSIENT_PUSH_ERRORS.has(error)) {
      this.setStatus(accountHash, this.online ? 'error' : 'offline', formatted);
      this.schedulePushRetry(accountHash, retryAfterSeconds);
      return;
    }
    if (!isPush && (error === 'network_error' || error === 'timeout')) {
      this.setStatus(
        accountHash,
        this.online ? 'error' : 'offline',
        `Server unreachable — using the locally saved data. (${formatted})`
      );
      return;
    }
    this.setStatus(accountHash, 'error', formatted);
  }

  private async enqueueSnapshotPush(
    accountHash: string,
    snapshot: WorkspacePayload,
    delayMs: number
  ): Promise<void> {
    const seq = (this.enqueueSeq.get(accountHash) ?? 0) + 1;
    this.enqueueSeq.set(accountHash, seq);

    let seqSet = this.activeEnqueueSeqs.get(accountHash);
    if (!seqSet) {
      seqSet = new Set<number>();
      this.activeEnqueueSeqs.set(accountHash, seqSet);
    }
    seqSet.add(seq);

    let resolveDispatch!: () => void;
    const dispatchPromise = new Promise<void>((resolve) => {
      resolveDispatch = resolve;
    });
    this.pendingEncryptDispatches.add(dispatchPromise);

    const markDispatched = () => {
      if (this.pendingEncryptDispatches.delete(dispatchPromise)) {
        resolveDispatch();
      }
    };

    const removeActiveSeq = () => {
      const current = this.activeEnqueueSeqs.get(accountHash);
      if (!current) return;
      current.delete(seq);
      if (current.size === 0) {
        this.activeEnqueueSeqs.delete(accountHash);
      }
    };

    const task = (async () => {
      try {
        if (!this.keys.has(accountHash)) return;
        if (!this.online) {
          this.setStatus(accountHash, 'offline');
          return;
        }

        const config = await getSyncConfig();
        if (!config) {
          this.setStatus(accountHash, 'idle', 'Sync is not configured.');
          return;
        }

        if (this.enqueueSeq.get(accountHash) !== seq) {
          return;
        }
        this.setStatus(accountHash, 'syncing');

        // Debounce first, so a burst of edits is compressed and encrypted once.
        // The workspace is already saved and marked dirty.
        await this.waitForDebounce(accountHash, delayMs);
        const key = this.keys.get(accountHash);
        if (
          this.enqueueSeq.get(accountHash) !== seq || !key ||
          this.pausedAccounts.has(accountHash) || !this.accountGate(accountHash)
        ) {
          return;
        }
        if (!this.online) {
          this.setStatus(accountHash, 'offline');
          return;
        }

        const meta = await getSyncMeta(accountHash);
        if ((meta.localVersion ?? 0) > snapshot.version) {
          // Another tab saved a newer revision and pushes it itself.
          removeActiveSeq();
          this.reconcileExternalSyncMeta(accountHash, meta);
          return;
        }
        this.showUnlocking(accountHash, key);
        const { ciphertext, iv } = await key.encrypt(snapshot);
        if (this.enqueueSeq.get(accountHash) !== seq) {
          return;
        }

        const envelope: EncryptedSyncEnvelope = {
          version: snapshot.version,
          baseVersion: meta.lastSyncedVersion,
          ciphertext,
          iv,
          updatedAt: snapshot.updatedAt
        };

        const responsePromise = requestEnqueuedPush(config, accountHash, envelope, 0);
        markDispatched();
        const response = await responsePromise;
        removeActiveSeq();

        if (response.success && 'superseded' in response && response.superseded) {
          return;
        }

        await this.withSyncLock(accountHash, false, () =>
          this.handlePushResponse(accountHash, snapshot, envelope, key, response)
        );
      } catch (error) {
        if (error instanceof PayloadTooLargeError || errorName(error) === 'PayloadTooLargeError') {
          this.handleErrorOutcome(accountHash, 'payload_too_large', 413, errorMessage(error), undefined, true);
          return;
        }
        debugWarn('enqueueSnapshotPush: failed (exception)', error);
        this.setStatus(
          accountHash,
          this.online ? 'error' : 'offline',
          errorMessage(error)
        );
        this.schedulePushRetry(accountHash);
      } finally {
        markDispatched();
        removeActiveSeq();
      }
    })();

    this.activeEnqueuePromises.add(task);
    try {
      await task;
    } finally {
      this.activeEnqueuePromises.delete(task);
    }
  }

  private async handlePushResponse(
    accountHash: string,
    localState: WorkspacePayload,
    envelope: EncryptedSyncEnvelope,
    key: SyncKey,
    response: Awaited<ReturnType<typeof requestRemotePush>>
  ): Promise<void> {
    if (response.success) {
      const pushedVersion = 'data' in response ? response.data.version : localState.version;
      await this.finalizeSuccessfulPush(accountHash, pushedVersion, response.etag, localState);
      return;
    }

    if (response.error === 'conflict' && response.serverState) {
      if (
        response.serverState.version === envelope.version &&
        response.serverState.updatedAt === envelope.updatedAt &&
        response.serverState.iv === envelope.iv &&
        response.serverState.ciphertext === envelope.ciphertext
      ) {
        debugLog('runPush: 409 matched exact pushed envelope; treating as idempotent success');
        await this.finalizeSuccessfulPush(
          accountHash,
          envelope.version,
          `"v${envelope.version}-${envelope.updatedAt}"`,
          localState
        );
        return;
      }
      debugWarn('runPush: conflict detected; server state is newer');
      this.pushRetryAttempts.delete(accountHash);
      try {
        const { ciphertext, iv } = response.serverState;
        this.showUnlocking(accountHash, key, ciphertext);
        const remoteState = await key.decrypt(ciphertext, iv);
        if (
          remoteState.version === localState.version &&
          remoteState.updatedAt === localState.updatedAt &&
          areWorkspacesEquivalent(localState, remoteState)
        ) {
          debugLog('runPush: 409 matched equivalent workspace payload; treating as idempotent success');
          await this.finalizeSuccessfulPush(
            accountHash,
            remoteState.version,
            `"v${remoteState.version}-${remoteState.updatedAt}"`,
            localState
          );
          return;
        }
        await this.handleConflict(accountHash, localState, remoteState);
      } catch (error) {
        console.warn('[gemini-projects] conflict payload decryption failed', error);
        if (errorName(error) === 'OperationError') {
          this.handleErrorOutcome(accountHash, 'decryption_failed');
        } else {
          this.setStatus(accountHash, 'error', 'Conflicting remote state could not be decrypted.');
        }
      }
      return;
    }

    debugWarn('runPush: push failed with error:', response.error, response.status, response.message);
    this.handleErrorOutcome(
      accountHash,
      response.error,
      response.status,
      response.message,
      response.retryAfterSeconds,
      true
    );
  }

  private async runPush(accountHash: string): Promise<void> {
    const key = this.keys.get(accountHash);
    if (!key) {
      const config = await getSyncConfig().catch(() => null);
      if (config) {
        debugWarn('runPush: no key in memory; preserving locked state for', accountHash.slice(0, 8));
        this.setLockedState(accountHash);
      } else {
        debugWarn('runPush: no key in memory; push aborted (status=idle).');
        this.setStatus(accountHash, 'idle', 'Sync is not configured.');
      }
      return;
    }
    if (!this.online) {
      debugWarn('runPush: offline; push aborted');
      this.setStatus(accountHash, 'offline');
      return;
    }

    const config = await getSyncConfig();
    if (!config) {
      debugWarn('runPush: no sync config; push aborted');
      this.setStatus(accountHash, 'idle', 'Sync is not configured.');
      return;
    }

    this.setStatus(accountHash, 'syncing');
    debugLog(
      `runPush: starting push (account: ${accountHash.slice(0, 8)}…, endpoint: ${config.serverUrl}, apiKeyPresent: ${Boolean(config.apiKey)})`
    );

    try {
      const [localState, meta] = await Promise.all([
        getWorkspace(accountHash),
        getSyncMeta(accountHash)
      ]);
      if (!meta.dirty && localState.version <= meta.lastSyncedVersion) {
        debugLog('runPush: workspace already synced by another tab; skipping redundant push');
        if (this.confirmedVersions.get(accountHash) === meta.lastSyncedVersion) {
          this.setStatus(accountHash, 'synced');
        } else {
          // Only the server can say whether it still has this version.
          await this.runPull(accountHash);
        }
        return;
      }
      this.showUnlocking(accountHash, key);
      const { ciphertext, iv } = await key.encrypt(localState);
      const envelope: EncryptedSyncEnvelope = {
        version: localState.version,
        baseVersion: meta.lastSyncedVersion,
        ciphertext,
        iv,
        updatedAt: localState.updatedAt
      };

      debugLog(`runPush: sending payload (version: ${localState.version}, baseVersion: ${meta.lastSyncedVersion}, updatedAt: ${localState.updatedAt})`);
      const response = await requestRemotePush(config, accountHash, envelope);
      debugLog('runPush: response received:', summarizeResponse(response));
      if (response.success && 'superseded' in response && response.superseded) {
        return;
      }
      await this.handlePushResponse(accountHash, localState, envelope, key, response);
    } catch (error) {
      if (error instanceof PayloadTooLargeError || errorName(error) === 'PayloadTooLargeError') {
        this.handleErrorOutcome(accountHash, 'payload_too_large', 413, errorMessage(error), undefined, true);
        return;
      }
      debugWarn('runPush: push failed (exception)', error);
      this.setStatus(
        accountHash,
        this.online ? 'error' : 'offline',
        errorMessage(error)
      );
      this.schedulePushRetry(accountHash);
    }
  }

  private async finalizeSuccessfulPush(
    accountHash: string,
    pushedVersion: number,
    etag: string | undefined,
    pushed: WorkspacePayload
  ): Promise<void> {
    this.pushRetryAttempts.delete(accountHash);
    this.autoMerges.delete(accountHash);
    if (pushed.version === pushedVersion) await saveSyncBase(accountHash, pushed);
    this.pausedAccounts.delete(accountHash);
    this.confirmedVersions.set(accountHash, pushedVersion);
    const { stillDirty } = await reconcileSyncMetaAfterPush(
      accountHash,
      pushedVersion,
      etag
    );
    if (stillDirty) {
      const hasActiveEnqueue = (this.activeEnqueueSeqs.get(accountHash)?.size ?? 0) > 0;
      if (!hasActiveEnqueue) {
        this.schedulePush(accountHash);
      }
      this.setStatus(accountHash, 'syncing');
    } else {
      this.setStatus(accountHash, 'synced');
    }
  }

  /**
   * Auto-pull: fetches the remote envelope, decrypts it and reconciles
   * version ordering. Aborts gracefully when offline or no key is unlocked.
   */
  async pull(accountHash: string, options?: { force?: boolean }): Promise<void> {
    if (!accountHash || !this.accountGate(accountHash)) return;
    if (!options?.force && this.pausedAccounts.has(accountHash)) {
      return;
    }
    if (!this.online) {
      this.setStatus(accountHash, 'offline');
      return;
    }
    if (!this.keys.has(accountHash)) {
      return;
    }
    const existingPull = this.inFlightPulls.get(accountHash);
    if (existingPull) {
      return existingPull;
    }

    const ifAvailable = !options?.force;
    const task = this.withSyncLock(accountHash, ifAvailable, () => this.runPull(accountHash))
      .then(() => undefined)
      .finally(() => {
        this.inFlightPulls.delete(accountHash);
      });
    this.inFlightPulls.set(accountHash, task);
    await task;
  }

  private async runPull(accountHash: string): Promise<void> {
    const config = await getSyncConfig();
    if (!config) {
      this.setStatus(accountHash, 'idle', 'Sync is not configured.');
      return;
    }
    debugLog(
      `runPull: using config (account: ${accountHash.slice(0, 8)}…, endpoint: ${config.serverUrl}, apiKeyPresent: ${Boolean(config.apiKey)})`
    );

    this.setStatus(accountHash, 'syncing');

    try {
      const [preMeta, localExists] = await Promise.all([
        getSyncMeta(accountHash),
        hasWorkspace(accountHash)
      ]);
      // Without stored key settings the server may still hold the old format,
      // which only a full download can tell.
      const ifNoneMatch =
        localExists && preMeta.etag && (await getSyncKdf(accountHash)) ? preMeta.etag : undefined;
      const response = await requestRemotePull(config, accountHash, ifNoneMatch);
      debugLog('runPull: response received:', summarizeResponse(response));

      if (!response.success) {
        if (response.error === 'not_found') {
          this.pausedAccounts.delete(accountHash);
          // Server has no state yet: seed it from the local workspace.
          debugLog(`runPull: 404 not_found; local workspace exists: ${localExists}. ${localExists ? 'Scheduling initial push (seed).' : 'Nothing to seed.'}`);
          this.confirmedVersions.delete(accountHash);
          await removeSyncBase(accountHash);
          if (localExists) {
            // The server lost or never had this account: forget what was synced.
            await withWorkspaceLock(accountHash, async () => {
              const local = await getWorkspaceInLock(accountHash);
              await updateSyncMeta(accountHash, {
                op: 'reset',
                lastSyncedVersion: 0,
                localVersion: local.version
              });
            });
            this.schedulePush(accountHash);
          } else {
            this.setStatus(accountHash, 'idle', 'Nothing to sync yet.');
          }
          return;
        }
        debugWarn('runPull: pull failed:', response.error, response.status, response.message);
        this.handleErrorOutcome(
          accountHash,
          response.error,
          response.status,
          response.message,
          response.retryAfterSeconds,
          false
        );
        return;
      }

      if ('notModified' in response && response.notModified) {
        this.pausedAccounts.delete(accountHash);
        debugLog('runPull: 304 Not Modified; skipping decryption');
        this.confirmedVersions.set(accountHash, preMeta.lastSyncedVersion);
        if (preMeta.dirty) {
          this.schedulePush(accountHash);
        } else {
          // Also covers a push the background finished after its tab closed.
          const local = await getWorkspace(accountHash);
          if (local.version === preMeta.lastSyncedVersion) await saveSyncBase(accountHash, local);
          this.setStatus(accountHash, 'synced');
        }
        return;
      }

      if (!('data' in response)) {
        this.setStatus(accountHash, 'error', 'Malformed remote sync response.');
        return;
      }

      const key = this.keys.get(accountHash);
      if (!key) {
        debugWarn('runPull: no key in memory; preserving locked state');
        this.setLockedState(accountHash);
        return;
      }

      let remoteState: WorkspacePayload;
      try {
        this.showUnlocking(accountHash, key, response.data.ciphertext);
        remoteState = await key.decrypt(response.data.ciphertext, response.data.iv);
      } catch (error) {
        if (errorName(error) === 'OperationError') {
          this.handleErrorOutcome(accountHash, 'decryption_failed');
          return;
        }
        throw error;
      }

      this.pausedAccounts.delete(accountHash);

      const { ciphertext } = response.data;
      const reconcile = async () => {
        const [localState, meta] = await Promise.all([
          getWorkspaceInLock(accountHash),
          getSyncMeta(accountHash)
        ]);
        const nextEtag = response.etag ?? meta.etag;
        debugLog(`runPull: version comparison — remote: ${remoteState.version}, local: ${localState.version}, dirty: ${meta.dirty}`);

        if (remoteState.version > localState.version) {
          if (meta.dirty) {
            return { kind: 'conflict' as const, localState };
          }
          // Local-first guard: a remote payload without any content (e.g.
          // intentional deletion on another device or an unexpected server
          // reset) must never silently wipe a populated local workspace.
          // Raise an explicit conflict so the user chooses whether to keep
          // local data or adopt the empty remote state.
          if (!workspaceHasContent(remoteState) && workspaceHasContent(localState)) {
            return { kind: 'conflict' as const, localState };
          }
          debugLog('runPull: remote is newer; adopting remote state');
          await putWorkspace(accountHash, remoteState);
          await updateSyncMeta(accountHash, {
            op: 'adopted',
            version: remoteState.version,
            etag: nextEtag
          });
          return { kind: 'adopted' as const };
        }

        if (localState.version > remoteState.version) {
          // A restored server holds older data than was synced. When the server
          // is ahead of lastSyncedVersion, leave it so the push answers 409.
          const behind = meta.lastSyncedVersion > remoteState.version;
          const unmarked = meta.lastSyncedVersion === remoteState.version && !meta.dirty;
          if (behind || unmarked) {
            await updateSyncMeta(accountHash, {
              op: 'reset',
              lastSyncedVersion: remoteState.version,
              localVersion: localState.version
            });
          }
          return { kind: 'push_local' as const };
        }

        if (meta.dirty) {
          if (!areWorkspacesEquivalent(localState, remoteState)) {
            return { kind: 'conflict' as const, localState };
          }
          await updateSyncMeta(accountHash, {
            op: 'adopted',
            version: remoteState.version,
            localVersion: localState.version,
            etag: nextEtag
          });
          return { kind: 'in_sync' as const };
        }

        if (meta.lastSyncedVersion === 0 && workspaceHasContent(remoteState)) {
          const localHasProjectsOrChats =
            Object.keys(localState.projects ?? {}).length > 0 ||
            Object.keys(localState.chats ?? {}).length > 0;
          if (localHasProjectsOrChats) {
            return { kind: 'conflict' as const, localState };
          }
          debugLog('runPull: initial sync at equal version; adopting remote state');
          await putWorkspace(accountHash, remoteState);
          await updateSyncMeta(accountHash, {
            op: 'adopted',
            version: remoteState.version,
            etag: nextEtag
          });
          return { kind: 'adopted' as const };
        }

        if (meta.lastSyncedVersion !== remoteState.version || (nextEtag && meta.etag !== nextEtag)) {
          await updateSyncMeta(accountHash, {
            op: 'adopted',
            version: remoteState.version,
            localVersion: localState.version,
            etag: nextEtag
          });
        }
        return { kind: 'in_sync' as const };
      };

      const outcome = await withWorkspaceLock(accountHash, async () => {
        const result = await reconcile();
        const upToDate = result.kind === 'in_sync' || result.kind === 'adopted';
        if (!upToDate || isCurrentFormat(ciphertext)) return result;
        // Old format on the server: a new version uploads it in the current one,
        // also when nothing was edited.
        const local = await getWorkspaceInLock(accountHash);
        const next: WorkspacePayload = { ...local, version: local.version + 1, updatedAt: Date.now() };
        await putWorkspace(accountHash, next);
        await updateSyncMeta(accountHash, {
          op: 'reset',
          lastSyncedVersion: remoteState.version,
          localVersion: next.version
        });
        return { kind: 'convert' as const };
      });

      if (outcome.kind === 'conflict') {
        debugWarn('runPull: conflicting local and remote state; raising conflict');
        await this.handleConflict(accountHash, outcome.localState, remoteState);
        return;
      }
      if (outcome.kind === 'in_sync' || outcome.kind === 'adopted') {
        this.confirmedVersions.set(accountHash, remoteState.version);
        await saveSyncBase(accountHash, remoteState);
      }
      if (outcome.kind === 'adopted') {
        emit(WORKSPACE_UPDATED_EVENT, { accountId: accountHash });
        this.setStatus(accountHash, 'synced');
        return;
      }
      if (outcome.kind === 'convert') {
        await saveSyncBase(accountHash, remoteState);
        emit(WORKSPACE_UPDATED_EVENT, { accountId: accountHash });
        this.schedulePush(accountHash);
        return;
      }
      if (outcome.kind === 'push_local') {
        debugLog('runPull: local is newer; scheduling push');
        this.schedulePush(accountHash);
        return;
      }
      debugLog('runPull: versions in sync');
      this.setStatus(accountHash, 'synced');
    } catch (error) {
      debugWarn('runPull: pull failed (exception)', error);
      // Local-first: a failed pull never touches the local workspace — the
      // panel keeps showing the locally saved folders/projects.
      this.setStatus(
        accountHash,
        this.online ? 'error' : 'offline',
        `Pull failed — continuing with the locally saved data (${errorMessage(error)}).`
      );
    }
  }

  /**
   * Applies the user's conflict verdict to the workspace as it is now, after
   * keeping a safety copy. With listed items the choice only decides those;
   * everything else is merged. Otherwise it applies to the whole workspace.
   */
  async resolveConflictResolution(
    resolution: SyncResolution,
    conflict: SyncConflictDetail,
    accountHash: string
  ): Promise<void> {
    // Keeps the conflict, so it can be resolved after confirmation.
    if (!this.accountGate(accountHash)) return;
    this.cancelScheduledPush(accountHash);
    await requestCancelPendingPush(accountHash);
    // Without the copy nothing is changed and the conflict stays open.
    await withWorkspaceLock(accountHash, () => saveSafetyCopyInLock(accountHash, resolution));
    this.unresolvedConflicts.delete(accountHash);
    this.autoMerges.delete(accountHash);

    const remote = conflict.remoteState;
    if (conflict.items?.length) {
      const prefer = resolution === 'keep_local' ? 'local' : resolution === 'keep_remote' ? 'remote' : undefined;
      await this.applyMerge(accountHash, remote, await getSyncBase(accountHash), prefer, true);
      return;
    }

    if (resolution === 'keep_remote') {
      await withWorkspaceLock(accountHash, async () => {
        await putWorkspace(accountHash, remote);
        await updateSyncMeta(accountHash, { op: 'adopted', version: remote.version });
      });
      await saveSyncBase(accountHash, remote);
      this.confirmedVersions.set(accountHash, remote.version);
      emit(WORKSPACE_UPDATED_EVENT, { accountId: accountHash });
      this.setStatus(accountHash, 'synced');
      return;
    }

    if (resolution === 'keep_local') {
      await withWorkspaceLock(accountHash, async () => {
        const local = await getWorkspaceInLock(accountHash);
        const next: WorkspacePayload = {
          ...local,
          version: Math.max(local.version, remote.version) + 1,
          updatedAt: Date.now()
        };
        await putWorkspace(accountHash, next);
        await updateSyncMeta(accountHash, {
          op: 'reset',
          lastSyncedVersion: remote.version,
          localVersion: next.version
        });
      });
      await this.executePush(accountHash);
      return;
    }

    // No base: the whole-workspace question is asked when it cannot be trusted.
    await this.applyMerge(accountHash, remote, null, undefined, true);
  }

  /**
   * Merges the server state into the current workspace and uploads the result.
   * Unless the user decided, a new conflict stops the merge and is returned.
   */
  private async applyMerge(
    accountHash: string,
    remote: WorkspacePayload,
    base: SyncBase | null,
    prefer: MergePreference | undefined,
    decided: boolean
  ): Promise<SyncConflictDetail | null> {
    const outcome = await withWorkspaceLock(accountHash, async () => {
      const current = await getWorkspaceInLock(accountHash);
      const { workspace, conflicts } = mergeWorkspaces(current, remote, accountHash, base, prefer);
      if (!decided && conflicts.length > 0) {
        return { conflict: { localState: current, remoteState: remote, items: conflicts } };
      }
      if (hasSameContent(workspace, remote)) {
        await putWorkspace(accountHash, remote);
        await updateSyncMeta(accountHash, { op: 'adopted', version: remote.version });
        return { push: false };
      }
      await putWorkspace(accountHash, workspace);
      await updateSyncMeta(accountHash, {
        op: 'reset',
        lastSyncedVersion: remote.version,
        localVersion: workspace.version
      });
      return { push: true };
    });
    if (outcome.conflict) return outcome.conflict;

    emit(WORKSPACE_UPDATED_EVENT, { accountId: accountHash });
    // The server's state is now part of the local one.
    await saveSyncBase(accountHash, remote);
    if (!outcome.push) {
      this.confirmedVersions.set(accountHash, remote.version);
      this.setStatus(accountHash, 'synced');
    } else if (decided) {
      await this.executePush(accountHash);
    } else {
      this.setStatus(accountHash, 'syncing');
      this.schedulePush(accountHash);
    }
    return null;
  }

  /**
   * Merges without asking when no item was changed on both sides. The first
   * sync has no base and asks about the whole workspace.
   */
  private async handleConflict(
    accountHash: string,
    localState: WorkspacePayload,
    remoteState: WorkspacePayload
  ): Promise<void> {
    let conflict: SyncConflictDetail = { localState, remoteState };
    const base = await getSyncBase(accountHash);
    // An empty server state without deletion records is a reset, not an edit.
    const emptied =
      !workspaceHasContent(remoteState) && workspaceHasContent(localState) && !remoteState.deleted;
    const merges = this.autoMerges.get(accountHash) ?? 0;
    if (base && !emptied && merges < MAX_AUTO_MERGES) {
      this.autoMerges.set(accountHash, merges + 1);
      this.cancelScheduledPush(accountHash);
      await requestCancelPendingPush(accountHash);
      const remaining = await this.applyMerge(accountHash, remoteState, base, undefined, false);
      if (!remaining) return;
      conflict = remaining;
    }
    this.unresolvedConflicts.set(accountHash, conflict);
    this.setStatus(accountHash, 'conflict');
    emit(SYNC_CONFLICT_EVENT, { accountId: accountHash });
  }

  /** Deriving a key takes a moment, especially on phones. */
  private showUnlocking(accountHash: string, key: SyncKey, ciphertext?: string): void {
    if (!key.isReady(ciphertext)) this.setStatus(accountHash, 'syncing', 'Unlocking…');
  }

  private setStatus(accountId: string, status: SyncStatus, message?: string, relay = true): void {
    this.statuses.set(accountId, status);
    if (message) {
      this.statusMessages.set(accountId, message);
    } else {
      this.statusMessages.delete(accountId);
    }
    const detail: SyncStatusDetail = { accountId, status, ...(message ? { message } : {}) };
    emit(SYNC_STATUS_EVENT, detail);
    // Other tabs hear about it through the background script: a
    // BroadcastChannel would be shared with the page.
    if (relay) void runtimeSendMessage({ action: 'SYNC_STATUS_RELAY', detail }).catch(() => undefined);
  }
}

export const syncEngine = new SyncEngine();
