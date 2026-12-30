import { ChatRef, Project, RuntimeState, StoredState, SyncMeta, SyncStatus, TabMessage } from '../shared/types';
import { getAccountIndex, normalizeCanonicalChatUrl, withActiveAccountScope } from '../shared/account';
import { errorMessage, errorName, errorStack, sanitizeStorageValue, storageLocalGet, storageLocalSet, webext, enableWipeGuard, WIPE_MARKER_KEY } from '../shared/webext';
import {
  createDefaultFeatureSettings,
  deleteWorkspaceProject,
  FEATURE_SETTINGS_CHANGED_EVENT,
  FEATURE_SETTINGS_KEY,
  FeatureSettings,
  getFeatureSettings,
  getLocalUiPrefs,
  getLocalUiPrefsKey,
  getSyncConfig,
  getSyncMetaKey,
  getSyncSettings,
  getWorkspace,
  getWorkspaceKey,
  initDebugLoggingFlag,
  isOwnSyncSettingsChange,
  moveWorkspaceChat,
  onWorkspaceSaved,
  setLocalUiPrefs,
  setWorkspaceChatPinned,
  setWorkspaceProjectPinned,
  SYNC_SETTINGS_KEY,
  upsertWorkspaceChatRefs,
  upsertWorkspaceProject,
  withWorkspaceLock,
  workspaceToStoredState
} from '../shared/storage';
import {
  syncEngine,
  SYNC_CONFLICT_EVENT,
  SYNC_STATUS_EVENT,
  WORKSPACE_UPDATED_EVENT
} from '../shared/syncEngine';
import { on } from '../shared/eventBus';
import { findOwnHost } from './dom/shadowRoots';
import {
  ACCOUNT_CHANGED_EVENT,
  ACCOUNT_STATE_EVENT,
  AccountChangeDetail,
  confirmRememberedAccount,
  getAccountState,
  getActiveAccountHash,
  initAccountWatcher,
  isAccountConfirmed,
  resolveActiveAccountHash
} from './accountWatcher';
import {
  findAnySidebarElement,
  findChatRowElement,
  findChatsListContainer,
  findChatsSection,
  findSidebarRoot,
  getConversationId,
  getConversationIdFromChatRow,
  getLinkConversationId,
  injectProjectsSection
} from './dom/anchors';
import { attachChatMenuEnhancer } from './dom/menus';
import {
  applyNativeChatVisibility as applySidebarChatVisibility,
  buildSidebarIndex,
  collectNativeChatLinks,
  detectNativePinned,
  ensureNativeRowsDraggable,
  HIDDEN_ATTR,
  normalizeTitle,
  scanNativeChats,
  SidebarIndex
} from './dom/nativeChats';
import { onSpaNavigation } from './dom/spaNavigation';
import { countUserTurns, findChatComposer, initComposerObserver, hasUserTurnsInChat } from './dom/composerObserver';
import { createInstructionGuard } from './prompts/instructionGuard';
import { createUnpinDetector } from './dom/unpinDetector';
import { initGeminiResponseFolding } from './gemini/responseFolding';
import * as prompts from './prompts';
import { composerContainsInstructions } from './prompts/composer';
import {
  configureInstructionsButton,
  injectProjectInstructions,
  prependProjectInstructions,
  removeInstructionPill,
  setInstructionsButtonVisible
} from './prompts/injector';
import { declineFallbackMerge, findFallbackWorkspace, mergeFallbackWorkspace } from './fallbackWorkspace';
import { installSidebarInspector } from './sidebarInspector';
import { CHAT_DRAG_MIME, createProjectsPanel } from './ui/projectsPanel';

const BUILD_MARKER = '2.2.6';
const RESCAN_DELAY_MS = 350;
const PANEL_READY_RETRY_MS = 120;
const PANEL_READY_RETRY_LIMIT = 40;
const MIN_EXPANDED_SIDEBAR_WIDTH = 180;
/** The account button normally appears within seconds; only then say it is missing. */
const ACCOUNT_NOTICE_DELAY_MS = 5_000;
const COLLAPSED_FOLDERS_KEY_PREFIX = 'collapsed_folders_';
/** Survives the full page navigation that opening a new chat triggers. */
const PENDING_NEW_CHAT_KEY = 'gp_pending_new_chat_project';

const state: RuntimeState = {
  projects: [],
  chatIndex: new Map(),
  collapsedProjectIds: new Set(),
  nativeConversationIds: new Set(),
  nativeChatsReady: false,
  ui: {
    createModalOpen: false,
    contextMenuOpen: false,
    pendingMoveConversationId: null
  },
  uiPrefs: { projectsCollapsed: false, foldersCollapsed: false }
};

let panel: ReturnType<typeof createProjectsPanel> | null = null;
let panelHost: HTMLElement | null = null;
let sidebarRoot: HTMLElement | null = null;
let chatsHeader: HTMLElement | null = null;
let chatsList: HTMLElement | null = null;
let rootObserver: MutationObserver | null = null;
let sidebarObserver: MutationObserver | null = null;
let sidebarAttrObserver: MutationObserver | null = null;
let sidebarResizeObserver: ResizeObserver | null = null;
let sidebarParentObserver: MutationObserver | null = null;
let chatsObserver: MutationObserver | null = null;
let rescanTimer: number | null = null;
let pendingPanelRetryCount = 0;
let lastRenderKey = '';
let chatMenuHandle: { openNativeChatMenu: (conversationId: string, anchorRect: DOMRect) => Promise<boolean> } | null = null;
let chatMenuOverlayShadow: ShadowRoot | null = null;

/** Project that should receive system-prompt injection for new conversations. */
let activeProjectId: string | null = null;
/** Project awaiting auto-assignment for a freshly created chat. */
let pendingNewChatProjectId: string | null = null;
/** Snapshot of conversation IDs that already existed before "New chat in project". */
let pendingNewChatPreExistingIds: Set<string> | null = null;
let composerObserver: { stop: () => void } | null = null;

/** Revision of the last local save shown in the sidebar. */
let appliedRevision: string | null = null;

const unpinDetector = createUnpinDetector();

/**
 * Reloads after the stored workspace changed, unless this tab wrote that
 * revision itself and has already applied it.
 */
async function reloadAfterStorageChange(accountHash: string, newValue: unknown): Promise<void> {
  const revision = (sanitizeStorageValue(newValue) as { iv?: string } | undefined)?.iv;
  // The write lock is held until the save returns; then let its caller apply it.
  await withWorkspaceLock(accountHash, async () => undefined);
  await new Promise((resolve) => window.setTimeout(resolve, 0));
  if (revision && revision === appliedRevision) return;
  await loadInitialState();
  applyNativeChatVisibility();
  renderPanelIfChanged();
}

/**
 * Applies a mutation result (the derived runtime view of the account's
 * workspace) to the in-memory sidebar state.
 */
function applyStoredState(next: StoredState): void {
  state.projects = next.projects;
  state.chatIndex = new Map(Object.entries(next.chatIndex));
  if (next.revision) {
    // A local save. Sidebar prefs are device-local and already current here;
    // the copy inside the workspace may be older.
    appliedRevision = next.revision;
    return;
  }
  state.uiPrefs = {
    projectsCollapsed: next.uiPrefs.projectsCollapsed === true,
    foldersCollapsed: next.uiPrefs.foldersCollapsed === true
  };
}

function applyVaultLockedNotice(): void {
  console.warn('[gemini-projects] workspace vault is locked for this account; data stays encrypted until its identity is available');
  panel?.showToast('Workspace locked: account identity unavailable');
}

const unlockInFlight = new Map<string, Promise<boolean>>();

/**
 * Re-derives the account's sync encryption key from the persisted settings
 * (the passphrase never lives in memory across page loads) and reconciles
 * with the server. Returns true when this call unlocked and pulled/pushed
 * so callers do not trigger a redundant immediate pull.
 */
async function ensureSyncUnlocked(accountHash: string): Promise<boolean> {
  if (!accountHash) return false;
  if (!isAccountConfirmed(accountHash)) {
    if (await getSyncConfig()) syncEngine.showAccountUnconfirmed(accountHash);
    return false;
  }
  if (syncEngine.hasKey(accountHash)) return false;
  const existing = unlockInFlight.get(accountHash);
  if (existing) return existing;

  const task = (async (): Promise<boolean> => {
    try {
      const settings = await getSyncSettings();
      const passphrase = settings.useGlobalPassphrase
        ? settings.globalPassphrase
        : settings.accountPassphrases[accountHash];
      if (!passphrase) {
        if (settings.serverUrl && settings.apiKey) {
          syncEngine.setLockedState(accountHash);
        }
        return false;
      }
      const derived = await syncEngine.setPassphrase(accountHash, passphrase);
      if (derived) {
        await syncEngine.pull(accountHash);
        await syncEngine.pushIfDirty(accountHash);
        return true;
      }
      return false;
    } catch (error) {
      console.warn('[gemini-projects] sync unlock failed', error);
      return false;
    } finally {
      unlockInFlight.delete(accountHash);
    }
  })();

  unlockInFlight.set(accountHash, task);
  return task;
}

let accountNoticeDue = false;
/** The fallback workspace waiting for the user's answer. */
let fallbackOffer: { accountHash: string; fallbackHash: string } | null = null;
let wasConfirmed: string | null = null;

/** Shows the pause of an unconfirmed account, or the offer to merge old data. */
async function refreshAccountNotice(): Promise<void> {
  const accountHash = getActiveAccountHash();
  if (!panel || !accountHash) return;

  if (isAccountConfirmed(accountHash)) {
    const offer = fallbackOffer?.accountHash === accountHash ? fallbackOffer : null;
    panel.setAccountNotice(offer && {
      message: 'Data saved before this account was recognized was found. Add it to this account?',
      actions: [
        { label: 'Merge', onClick: () => void answerFallbackOffer(offer, true) },
        { label: 'Not now', onClick: () => void answerFallbackOffer(offer, false) }
      ]
    });
    return;
  }

  const state = getAccountState();
  const configured = Boolean(await getSyncConfig().catch(() => null));
  if (accountHash !== getActiveAccountHash() || isAccountConfirmed(accountHash)) return;
  if (!accountNoticeDue || (state === 'remembered' && !configured)) {
    panel?.setAccountNotice(null);
    return;
  }
  panel?.setAccountNotice(
    state === 'remembered'
      ? {
          message: 'Account not confirmed — sync is paused.',
          actions: [{ label: 'Confirm account', onClick: confirmRememberedAccount }]
        }
      : {
          message: 'Account not confirmed. Changes are saved in a separate local workspace and are not synced.',
          actions: []
        }
  );
}

async function answerFallbackOffer(
  offer: { accountHash: string; fallbackHash: string },
  merge: boolean
): Promise<void> {
  // The account may have changed while the notice was shown.
  if (!isAccountConfirmed(offer.accountHash)) return;
  fallbackOffer = null;
  try {
    if (merge) {
      await mergeFallbackWorkspace(offer.accountHash, offer.fallbackHash);
      panel?.showToast('Data added to this account');
    } else {
      await declineFallbackMerge(offer.accountHash, offer.fallbackHash);
    }
  } catch (error) {
    console.warn('[gemini-projects] fallback workspace merge failed', error);
    panel?.showToast('Could not merge. The old data was kept.');
  }
  await refreshAccountNotice();
}

/** Pauses or resumes sync when the certainty about the account changes. */
async function handleAccountState(accountHash: string): Promise<void> {
  if (accountHash !== getActiveAccountHash()) return;
  if (!isAccountConfirmed(accountHash)) {
    wasConfirmed = null;
    if (await getSyncConfig()) syncEngine.showAccountUnconfirmed(accountHash);
  } else if (wasConfirmed !== accountHash) {
    wasConfirmed = accountHash;
    // A tab that paused after deriving the key only has to catch up.
    if (!(await ensureSyncUnlocked(accountHash))) {
      await syncEngine.pull(accountHash);
      await syncEngine.pushIfDirty(accountHash);
    }
    const fallbackHash = await findFallbackWorkspace(accountHash, getAccountIndex());
    fallbackOffer = fallbackHash ? { accountHash, fallbackHash } : null;
  }
  await refreshAccountNotice();
}

/** Drops the key and unlocks again with the settings as they are now. */
async function reunlockSync(accountHash: string): Promise<void> {
  syncEngine.clearPassphrase(accountHash);
  // An unlock that is still running read the old settings.
  await unlockInFlight.get(accountHash);
  syncEngine.clearPassphrase(accountHash);
  await ensureSyncUnlocked(accountHash);
}

/** All local data was deleted: this page's copy must not come back. */
function reloadAfterWipe(): void {
  syncEngine.stop();
  window.location.reload();
}

/** Status changes of other tabs and a data wipe arrive from the background script. */
function installTabMessageListener(): void {
  webext.runtime?.onMessage?.addListener((message: TabMessage, sender: { id?: string }) => {
    if (sender?.id !== webext.runtime.id) return;
    const incoming = sanitizeStorageValue(message);
    if (incoming?.action === 'SYNC_STATUS_CHANGED') {
      syncEngine.applyRemoteStatus(incoming.detail);
    } else if (incoming?.action === 'SYNC_DATA_WIPED') {
      reloadAfterWipe();
    }
  });
}

/**
 * Sync engine bootstrap: local workspace writes debounce a background push,
 * window focus / connectivity changes trigger reconciliation pulls, and
 * remote updates refresh the sidebar without a page reload.
 */
function initWorkspaceSync(): void {
  syncEngine.setAccountGate(isAccountConfirmed);
  on(ACCOUNT_STATE_EVENT, ({ accountId }) => {
    handleAccountState(accountId).catch((error) =>
      console.warn('[gemini-projects] account state handling failed', error)
    );
  });
  window.setTimeout(() => {
    accountNoticeDue = true;
    void refreshAccountNotice();
  }, ACCOUNT_NOTICE_DELAY_MS);

  onWorkspaceSaved((accountHash, payload) => syncEngine.schedulePush(accountHash, payload));

  const resumeSync = () => {
    const accountHash = getActiveAccountHash();
    if (!accountHash) return;
    ensureSyncUnlocked(accountHash)
      .then((unlockedAndPulled) => {
        if (!unlockedAndPulled) {
          return syncEngine.pull(accountHash);
        }
      })
      .catch((error) =>
        console.warn('[gemini-projects] focus pull failed', error)
      );
  };

  window.addEventListener('focus', resumeSync);

  // Mobile browsers fire `focus` unreliably when switching between apps and
  // Gemini tabs; document visibility is the dependable signal there.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      resumeSync();
    } else {
      // Backgrounding a mobile tab freezes timers: push any debounced edits
      // right away instead of losing them to the suspension.
      syncEngine.flushPendingPushes();
    }
  });

  window.addEventListener('pagehide', () => {
    syncEngine.flushPendingPushes();
  });

  window.addEventListener('online', () => {
    syncEngine.setOnlineState(true);
    const accountHash = getActiveAccountHash();
    if (!accountHash) return;
    ensureSyncUnlocked(accountHash)
      .then((unlockedAndPulled) => {
        if (!unlockedAndPulled) {
          return syncEngine.pull(accountHash);
        }
      })
      .catch((error) =>
        console.warn('[gemini-projects] reconnect pull failed', error)
      );
  });

  window.addEventListener('offline', () => {
    syncEngine.setOnlineState(false);
  });

  on(WORKSPACE_UPDATED_EVENT, () => {
    loadInitialState()
      .catch(() => undefined)
      .then(() => {
        applyNativeChatVisibility();
        renderPanelIfChanged();
        scheduleRescan(0);
      });
  });

  on(SYNC_CONFLICT_EVENT, ({ accountId }) => {
    console.warn('[gemini-projects] sync conflict awaiting resolution', accountId);
  });

  on(SYNC_STATUS_EVENT, (detail) => {
    const activeAccountHash = getActiveAccountHash();
    if (!detail?.status || !activeAccountHash || detail.accountId !== activeAccountHash) {
      return;
    }
    panel?.updateSyncStatus(detail.status, detail.message);
  });

  on('gemini-workspace:vault-locked', () => {
    applyVaultLockedNotice();
  });

  webext.storage?.onChanged?.addListener((
    changes: Record<string, unknown>,
    area: string
  ) => {
    if (area === 'local' && changes[WIPE_MARKER_KEY]) {
      // Removing the key is not a new wipe.
      if ((changes[WIPE_MARKER_KEY] as { newValue?: unknown }).newValue !== undefined) reloadAfterWipe();
      return;
    }
    if (area === 'local' && changes[FEATURE_SETTINGS_KEY]) {
      void getFeatureSettings()
        .then((settings) => {
          cachedFeatureSettings = settings;
          refreshInstructionsButton();
        })
        .catch(() => undefined);
    }

    const accountHash = getActiveAccountHash();
    if (!accountHash) return;

    if (area === 'local') {
      if (changes[getWorkspaceKey(accountHash)]) {
        const change = changes[getWorkspaceKey(accountHash)] as { newValue?: unknown } | undefined;
        reloadAfterStorageChange(accountHash, change?.newValue)
          .catch((error) => console.warn('[gemini-projects] workspace reload failed', error));
      }
      if (changes[getLocalUiPrefsKey(accountHash)]) {
        getLocalUiPrefs(accountHash)
          .then((prefs) => {
            if (!prefs) return;
            state.uiPrefs = {
              projectsCollapsed: prefs.projectsCollapsed === true,
              foldersCollapsed: prefs.foldersCollapsed === true
            };
            renderPanelIfChanged();
          })
          .catch(() => undefined);
      }
      if (changes[SYNC_SETTINGS_KEY]) {
        const change = changes[SYNC_SETTINGS_KEY] as { newValue?: unknown } | undefined;
        if (!isOwnSyncSettingsChange(change?.newValue)) {
          void reunlockSync(accountHash);
        }
      }
      if (changes[getSyncMetaKey(accountHash)]) {
        const change = changes[getSyncMetaKey(accountHash)] as { newValue?: unknown } | undefined;
        const rawMeta = sanitizeStorageValue(change?.newValue);
        if (rawMeta && typeof rawMeta === 'object') {
          syncEngine.reconcileExternalSyncMeta(accountHash, rawMeta as Partial<SyncMeta>);
        }
      }
    }
  });
}

/** Re-applies the engine's live status to the header badge (e.g. after account switch). */
function refreshSyncStatusBadge(): void {
  const accountHash = getActiveAccountHash();
  const status = accountHash ? syncEngine.getSyncStatus(accountHash) : 'unconfigured';
  const message = accountHash ? syncEngine.getSyncStatusMessage(accountHash) : undefined;
  panel?.updateSyncStatus(status, message);
}

async function bootstrap() {
  enableWipeGuard();
  document.documentElement.setAttribute('data-gp-build', BUILD_MARKER);
  console.info('[gemini-projects] build', BUILD_MARKER);
  // Load the debug-logging gate and feature settings from persisted settings
  // before any sync or render activity runs.
  void initDebugLoggingFlag();
  void getFeatureSettings()
    .then((settings) => {
      cachedFeatureSettings = settings;
      refreshInstructionsButton();
    })
    .catch(() => undefined);

  installSidebarInspector();
  installNativeHideStyle();
  installChatDragSources();
  initAccountWatcher();
  initWorkspaceSync();
  installTabMessageListener();
  on(ACCOUNT_CHANGED_EVENT, handleAccountChanged);
  await loadInitialState();
  refreshSyncStatusBadge();
  // Resume server sync for this account (re-derives the key + initial pull).
  resolveActiveAccountHash()
    .then((accountHash) => ensureSyncUnlocked(accountHash))
    .catch((error) => console.warn('[gemini-projects] initial sync unlock failed', error));
  observeDocumentForSidebar();
  installLifecycleRescans();
  runStage('responseFolding', () => initGeminiResponseFolding());
  runStage('prompts', () => prompts.bootstrap());
  runStage('projectInstructions', () => initProjectInstructionInjection());
}

/* ------------------------------------------------------------------ *
 * Project system-prompt & notes injection lifecycle
 * ------------------------------------------------------------------ */

/** Effective instructions resolved for the container a chat lives in. */
interface ProjectInstructions {
  systemPrompt: string;
  notes: string;
  projectName: string;
}

/**
 * Walks the container's ancestor chain (subfolder -> project) and, per field,
 * takes the nearest container that defines a value, so chats inside
 * subfolders inherit their parent project's system prompt and notes. The
 * account workspace is authoritative; the sidebar state is only a fallback.
 */
async function resolveProjectInstructions(projectId: string | null): Promise<ProjectInstructions | null> {
  if (!projectId) return null;

  const byId = new Map(state.projects.map((project) => [project.id, project]));
  const chain: Project[] = [];
  const seen = new Set<string>();
  let cursor = byId.get(projectId);
  while (cursor && !seen.has(cursor.id)) {
    seen.add(cursor.id);
    chain.push(cursor);
    cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
  }
  if (!chain.length) return null;

  let workspaceProjects: Record<string, Project> | null = null;
  const accountHash = getActiveAccountHash();
  if (accountHash) {
    try {
      workspaceProjects = (await getWorkspace(accountHash)).projects ?? null;
    } catch (error) {
      console.warn('[gemini-projects] workspace instruction lookup failed', error);
    }
  }

  const metaOf = (id: string): Project | undefined => workspaceProjects?.[id] ?? byId.get(id);

  let systemPrompt = '';
  let notes = '';
  let sourceName = '';
  for (const node of chain) {
    const meta = metaOf(node.id);
    if (!systemPrompt && (meta?.systemPrompt ?? '').trim()) {
      systemPrompt = (meta?.systemPrompt ?? '').trim();
      sourceName = meta?.name || node.name;
    }
    if (!notes && (meta?.notes ?? '').trim()) {
      notes = (meta?.notes ?? '').trim();
      if (!sourceName) sourceName = meta?.name || node.name;
    }
    if (systemPrompt && notes) break;
  }

  if (!systemPrompt && !notes) return null;
  return { systemPrompt, notes, projectName: sourceName || chain[0].name };
}

/**
 * Conversation whose injected instruction block the user removed via the
 * status pill. `'blank'` covers fresh conversations that do not have an id
 * yet; the dismissal carries over to the conversation created by the first
 * send and resets when a different conversation is opened.
 */
let dismissedInstructionKey: string | null = null;
const DISMISS_KEY_BLANK = 'blank';

/** Conversation whose editor did not keep the inserted instructions. */
let rejectedInstructionKey: string | null = null;

const instructionGuard = createInstructionGuard({
  getConversationId: () => getConversationId(window.location.href),
  countUserTurns,
  containsInstructions: composerContainsInstructions,
  onDeleted: (conversationId) => {
    dismissedInstructionKey = conversationId ?? DISMISS_KEY_BLANK;
    removeInstructionPill();
  },
  onRejected: (conversationId) => {
    dismissedInstructionKey = conversationId ?? DISMISS_KEY_BLANK;
    rejectedInstructionKey = dismissedInstructionKey;
    removeInstructionPill();
    refreshInstructionsButton();
    panel?.showToast('Instructions could not be added. Use the "Add instructions" button.');
  }
});

/** The next blank composer may receive instructions again. */
function resetInstructionState(): void {
  instructionGuard.reset();
  dismissedInstructionKey = null;
  rejectedInstructionKey = null;
}

/**
 * Synchronous chain check against the sidebar state (kept in sync with the
 * workspace by every save/sync path): true when the chat's container or any
 * of its ancestors defines a system prompt or notes.
 */
function projectChainHasInstructions(projectId: string | null): boolean {
  if (!projectId) return false;
  const byId = new Map(state.projects.map((project) => [project.id, project]));
  let cursor = byId.get(projectId);
  const seen = new Set<string>();
  while (cursor && !seen.has(cursor.id)) {
    seen.add(cursor.id);
    if ((cursor.systemPrompt ?? '').trim() || (cursor.notes ?? '').trim()) return true;
    cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
  }
  return false;
}

/** Resolves the container the current conversation (or pending new chat) belongs to. */
function currentInstructionProjectId(): string | null {
  const conversationId = getConversationId(window.location.href);
  const projectId = conversationId
    ? state.chatIndex.get(conversationId)?.projectId ?? null
    : null;
  return projectId ?? activeProjectId ?? pendingNewChatProjectId;
}

let cachedFeatureSettings: FeatureSettings = createDefaultFeatureSettings();

/**
 * Shows/hides the composer-toolbar "Add instructions" button: only when the
 * setting is enabled AND the current conversation's project chain has
 * instructions configured.
 */
function refreshInstructionsButton(): void {
  // After a failed insertion the button is offered even if it is switched off.
  const conversationKey = getConversationId(window.location.href) ?? DISMISS_KEY_BLANK;
  const visible =
    (cachedFeatureSettings.showInstructionsButton || rejectedInstructionKey === conversationKey) &&
    projectChainHasInstructions(currentInstructionProjectId());
  setInstructionsButtonVisible(visible);
}

/** Composer-toolbar action: manually add the project instructions to the composer. */
function handleManualInjectInstructions(): void {
  void (async () => {
    try {
      const composer = findChatComposer();
      if (!composer) {
        panel?.showToast('Open a chat to add instructions.');
        return;
      }
      const conversationId = getConversationId(window.location.href);
      const projectId = currentInstructionProjectId();
      if (!projectId) {
        panel?.showToast('This chat is not in a project.');
        return;
      }
      if (composerContainsInstructions(composer)) {
        panel?.showToast('Instructions are already in the message.');
        return;
      }
      const instructions = await resolveProjectInstructions(projectId);
      if (!instructions) {
        panel?.showToast('This project has no system prompt or notes.');
        return;
      }
      const injected = prependProjectInstructions(composer, {
        ...instructions,
        onManualRemove: () => {
          dismissedInstructionKey = conversationId ?? DISMISS_KEY_BLANK;
        }
      });
      if (injected) {
        instructionGuard.inserted(composer);
        panel?.showToast('Instructions added to the message');
      }
    } catch (error) {
      console.warn('[gemini-projects] manual instruction injection failed', error);
    }
  })();
}

function savePendingNewChat(projectId: string, preExistingIds: Set<string>): void {
  try {
    sessionStorage.setItem(
      PENDING_NEW_CHAT_KEY,
      JSON.stringify({ projectId, preExistingIds: Array.from(preExistingIds) })
    );
  } catch {
    // sessionStorage may be unavailable in restricted contexts; injection still
    // works via the in-memory fallback when no full navigation occurs.
  }
}

function readPendingNewChat(): { projectId: string; preExistingIds: Set<string> } | null {
  try {
    const raw = sessionStorage.getItem(PENDING_NEW_CHAT_KEY);
    if (!raw) return null;
    if (raw.startsWith('{')) {
      const parsed = JSON.parse(raw) as { projectId?: unknown; preExistingIds?: unknown };
      if (typeof parsed.projectId !== 'string' || !parsed.projectId) return null;
      const ids = Array.isArray(parsed.preExistingIds)
        ? parsed.preExistingIds.filter((id): id is string => typeof id === 'string')
        : [];
      return { projectId: parsed.projectId, preExistingIds: new Set(ids) };
    }
    return { projectId: raw, preExistingIds: new Set() };
  } catch {
    return null;
  }
}

/**
 * Watches Gemini's chat surface and keeps the active project's system prompt
 * (and notes) in the composer: injected when a project chat is opened or a
 * fresh project conversation becomes ready, and re-applied after every send
 * so each outgoing message carries the instructions. Both behaviors honor the
 * "Automatically add project instructions" setting.
 */
function initProjectInstructionInjection(): void {
  // A "New chat in project" action navigates to a fresh conversation via a full
  // page load; restore the pending project so injection still fires afterwards.
  const pending = readPendingNewChat();
  if (pending) {
    pendingNewChatProjectId = pending.projectId;
    pendingNewChatPreExistingIds = new Set([
      ...pending.preExistingIds,
      ...state.chatIndex.keys(),
      ...state.nativeConversationIds
    ]);
  }

  // A reload straight into an existing conversation (e.g. Gemini performed a
  // full navigation when the first message was sent) cancels the pending
  // new-chat assignment; it must not capture an unrelated conversation.
  const currentConversationId = getConversationId(window.location.href);
  if (currentConversationId && pendingNewChatProjectId) {
    pendingNewChatProjectId = null;
    pendingNewChatPreExistingIds = null;
    try {
      sessionStorage.removeItem(PENDING_NEW_CHAT_KEY);
    } catch {
      // sessionStorage unavailable — in-memory value already cleared.
    }
  }

  on(FEATURE_SETTINGS_CHANGED_EVENT, (detail) => {
    if (detail) {
      cachedFeatureSettings = detail;
      refreshInstructionsButton();
      return;
    }
    void getFeatureSettings()
      .then((settings) => {
        cachedFeatureSettings = settings;
        refreshInstructionsButton();
      })
      .catch(() => undefined);
  });
  configureInstructionsButton(() => handleManualInjectInstructions());

  composerObserver = initComposerObserver({
    onNewChatReady: (composer) => {
      void (async () => {
        const projectId = pendingNewChatProjectId ?? activeProjectId;
        if (!projectId) return;
        if (!(await instructionGuard.mayInsert())) return;
        // Only inject into genuinely new, blank conversations. A conversation
        // that already carries an id (including a just-sent first message whose
        // turn has not rendered yet) must never be touched here.
        const conversationId = getConversationId(window.location.href);
        if (conversationId && !pendingNewChatProjectId) return;
        const featureSettings = await getFeatureSettings().catch(() => createDefaultFeatureSettings());
        if (!featureSettings.autoApplyProjectInstructions) return;
        if (dismissedInstructionKey === (conversationId ?? DISMISS_KEY_BLANK)) return;
        const instructions = await resolveProjectInstructions(projectId);
        if (!instructions) return;
        if (hasUserTurnsInChat()) return;
        try {
          const injected = injectProjectInstructions(composer, {
            ...instructions,
            onManualRemove: () => {
              instructionGuard.reset();
              dismissedInstructionKey = conversationId ?? DISMISS_KEY_BLANK;
            }
          });
          if (injected) instructionGuard.inserted(composer);
        } catch (error) {
          console.warn('[gemini-projects] instruction injection failed', error);
        }
      })();
    },
    onOngoingChatComposerReady: (composer, conversationId) => {
      void (async () => {
        try {
          if (!conversationId) return;
          const featureSettings = await getFeatureSettings().catch(() => createDefaultFeatureSettings());
          if (!featureSettings.autoApplyProjectInstructions) return;
          if (!(await instructionGuard.mayInsert())) return;
          if (dismissedInstructionKey === conversationId) return;
          const projectId = state.chatIndex.get(conversationId)?.projectId ?? null;
          if (!projectId) return;
          const instructions = await resolveProjectInstructions(projectId);
          if (!instructions) return;
          // The user may have started typing or navigated away while the
          // workspace lookup was in flight; injection only applies to a
          // blank composer in the same conversation.
          if (getConversationId(window.location.href) !== conversationId) return;
          const injected = injectProjectInstructions(composer, {
            ...instructions,
            onManualRemove: () => {
              instructionGuard.reset();
              dismissedInstructionKey = conversationId;
            }
          });
          if (injected) instructionGuard.inserted(composer);
        } catch (error) {
          console.warn('[gemini-projects] ongoing instruction injection failed', error);
        }
      })();
    },
    onConversationChanged: (conversationId, previousConversationId) => {
      removeInstructionPill();
      // Leaving a chat ends its insertion; the start page turning into a chat does not.
      if (previousConversationId || !conversationId) instructionGuard.reset();
      if (!conversationId) {
        rejectedInstructionKey = null;
      } else if (rejectedInstructionKey === DISMISS_KEY_BLANK && !previousConversationId) {
        rejectedInstructionKey = conversationId;
      }
      // Per-conversation instruction dismissal: reset when moving to another
      // conversation, but carry a fresh-chat removal over to the brand-new
      // conversation created by that chat's first send.
      if (!conversationId) {
        dismissedInstructionKey = null;
      } else if (previousConversationId) {
        dismissedInstructionKey = null;
      } else if (dismissedInstructionKey === DISMISS_KEY_BLANK) {
        dismissedInstructionKey = state.chatIndex.has(conversationId) ? null : conversationId;
      }
      if (pendingNewChatProjectId && conversationId) {
        const projectId = pendingNewChatProjectId;
        const preExistingIds = pendingNewChatPreExistingIds;
        pendingNewChatProjectId = null;
        pendingNewChatPreExistingIds = null;
        try {
          sessionStorage.removeItem(PENDING_NEW_CHAT_KEY);
        } catch {
          // sessionStorage unavailable — in-memory value already cleared.
        }
        const wasPreExisting = preExistingIds
          ? preExistingIds.has(conversationId)
          : state.chatIndex.has(conversationId);
        if (wasPreExisting) {
          // The user opened an existing conversation instead of sending the new
          // chat. Cancel the pending assignment rather than capturing it.
          const existingChat = state.chatIndex.get(conversationId);
          activeProjectId = existingChat?.projectId ?? null;
          panel?.setActiveProject(activeProjectId);
          refreshInstructionsButton();
          return;
        }
        activeProjectId = projectId;
        panel?.setActiveProject(projectId);
        handleMoveChat(conversationId, projectId).catch((error) =>
          console.warn('[gemini-projects] auto-assign new chat failed', error)
        );
        panel?.showToast('New chat added to project');
        refreshInstructionsButton();
        return;
      }
      if (conversationId) {
        const chat = state.chatIndex.get(conversationId);
        activeProjectId = chat?.projectId ?? null;
        panel?.setActiveProject(activeProjectId);
      } else if (!pendingNewChatProjectId) {
        activeProjectId = null;
        panel?.setActiveProject(null);
      }
      refreshInstructionsButton();
    }
  });
}

/**
 * Loads the active account's encrypted workspace partition into the sidebar
 * state. The account partition is the single source of truth: switching
 * Google accounts swaps the entire dataset, never sharing one between them.
 *
 * The load is purely local (no server round-trip), and a failed read is
 * retried once: the locally saved workspace is the fallback source of truth,
 * so a transient storage/vault hiccup must never leave the sidebar empty for
 * the session.
 */
let stateLoadGeneration = 0;

async function loadInitialState() {
  const generation = ++stateLoadGeneration;
  const loadWorkspace = async () => {
    const accountHash = await resolveActiveAccountHash();
    const [workspace, localUiPrefs] = await Promise.all([
      getWorkspace(accountHash),
      getLocalUiPrefs(accountHash).catch(() => null)
    ]);
    if (generation !== stateLoadGeneration) return;
    const activeHash = getActiveAccountHash();
    if (activeHash && activeHash !== accountHash) return;
    const stored = workspaceToStoredState(workspace);
    if (localUiPrefs) {
      stored.uiPrefs = localUiPrefs;
    }
    applyStoredState(stored);
  };

  try {
    await loadWorkspace();
  } catch (error) {
    if (generation !== stateLoadGeneration) return;
    if (errorName(error) === 'VaultLockedError') {
      applyVaultLockedNotice();
    } else {
      console.error('[gemini-projects] workspace load failed; starting empty:',
        errorMessage(error), '\n', errorStack(error));
    }
    await new Promise((resolve) => window.setTimeout(resolve, 400));
    if (generation !== stateLoadGeneration) return;
    try {
      await loadWorkspace();
    } catch (retryError) {
      if (generation !== stateLoadGeneration) return;
      if (errorName(retryError) === 'VaultLockedError') {
        applyVaultLockedNotice();
      } else {
        console.error('[gemini-projects] workspace load retry failed; starting empty:',
          errorMessage(retryError), '\n', errorStack(retryError));
      }
    }
  }
  if (generation !== stateLoadGeneration) return;
  await loadCollapsedFolders(getActiveAccountHash(), generation);
}

/* ------------------------------------------------------------------ *
 * Persistent per-account folder collapse state
 * ------------------------------------------------------------------ */

async function loadCollapsedFolders(accountHash: string | null, generation?: number): Promise<void> {
  if (!accountHash) {
    if (generation === undefined || generation === stateLoadGeneration) {
      state.collapsedProjectIds.clear();
    }
    return;
  }
  const key = `${COLLAPSED_FOLDERS_KEY_PREFIX}${accountHash}`;
  try {
    const result = await storageLocalGet<Record<string, unknown>>([key]);
    if (generation !== undefined && generation !== stateLoadGeneration) return;
    const activeHash = getActiveAccountHash();
    if (activeHash && activeHash !== accountHash) return;
    const raw = result[key];
    state.collapsedProjectIds = new Set(
      Array.isArray(raw) ? raw.filter((entry): entry is string => typeof entry === 'string') : []
    );
  } catch (error) {
    if (generation !== undefined && generation !== stateLoadGeneration) return;
    console.warn('[gemini-projects] collapsed-folder load failed', error);
    state.collapsedProjectIds.clear();
  }
}

function persistCollapsedFolders(accountHash: string | null): void {
  if (!accountHash) return;
  storageLocalSet({ [`${COLLAPSED_FOLDERS_KEY_PREFIX}${accountHash}`]: Array.from(state.collapsedProjectIds) }).catch(
    (error) => console.warn('[gemini-projects] collapsed-folder persist failed', error)
  );
}

function disconnectRootObserver() {
  rootObserver?.disconnect();
  rootObserver = null;
}

function ensureRootObserver() {
  if (rootObserver) return;
  rootObserver = new MutationObserver(() => scheduleRescan());
  rootObserver.observe(document.body, { childList: true, subtree: true });
}

function observeDocumentForSidebar() {
  disconnectRootObserver();
  ensureRootObserver();
  scheduleRescan(0);
}

function handleAccountChanged(detail: AccountChangeDetail): void {
  console.info(
    '[gemini-projects] account changed',
    detail?.previousHash ?? '(initial)',
    '->',
    detail?.newHash
  );
  // Drop the previous account's ephemeral sync key from memory so only the
  // logged-in account's material is held at any time.
  if (detail?.previousHash) {
    syncEngine.clearPassphrase(detail.previousHash);
  }
  // Nothing of the previous account may stay visible if the load below fails.
  state.projects = [];
  state.chatIndex = new Map();
  state.collapsedProjectIds.clear();
  activeProjectId = null;
  pendingNewChatProjectId = null;
  pendingNewChatPreExistingIds = null;
  resetInstructionState();
  unpinDetector.reset();
  panel?.setActiveProject(null);
  fallbackOffer = null;
  sessionStorage.removeItem(PENDING_NEW_CHAT_KEY);
  state.ui = {
    createModalOpen: false,
    contextMenuOpen: false,
    pendingMoveConversationId: null
  };
  lastRenderKey = '';
  applyNativeChatVisibility();
  renderPanelIfChanged();
  loadInitialState()
    .catch(() => undefined)
    .then(() => ensureSyncUnlocked(detail?.newHash ?? ''))
    .catch(() => undefined)
    .then(() => {
      applyNativeChatVisibility();
      renderPanelIfChanged();
      refreshSyncStatusBadge();
      scheduleRescan(0);
    });
}

function scheduleRescan(delay = RESCAN_DELAY_MS) {
  // Gemini continuously mutates parts of the page (streaming state, badges,
  // focus helpers, etc.). Restarting the timer for every mutation can starve
  // the sidebar scan forever, leaving Projects absent on an otherwise ready
  // page. Keep the first scheduled scan; only an explicit immediate rescan
  // is allowed to pre-empt a delayed one.
  if (rescanTimer !== null) {
    if (delay > 0) return;
    window.clearTimeout(rescanTimer);
  }
  rescanTimer = window.setTimeout(() => {
    rescanTimer = null;
    runStage('rescanSidebar', rescanSidebar);
  }, delay);
}

function disconnectSidebarObservers() {
  sidebarObserver?.disconnect();
  sidebarObserver = null;
  sidebarAttrObserver?.disconnect();
  sidebarAttrObserver = null;
  sidebarResizeObserver?.disconnect();
  sidebarResizeObserver = null;
  sidebarParentObserver?.disconnect();
  sidebarParentObserver = null;
}

function bindSidebarObservers(nextSidebar: HTMLElement) {
  if (sidebarRoot === nextSidebar) return;

  disconnectSidebarObservers();
  sidebarRoot = nextSidebar;

  sidebarObserver = new MutationObserver(() => scheduleRescan());
  sidebarObserver.observe(sidebarRoot, { childList: true, subtree: true });

  // Observe class/style/visibility attribute changes on the sidebar and its
  // container without subtree: true so chat streaming never triggers rescans.
  sidebarAttrObserver = new MutationObserver(() => scheduleRescan());
  const attrOptions: MutationObserverInit = {
    attributes: true,
    attributeFilter: ['class', 'style', 'aria-hidden', 'inert']
  };
  sidebarAttrObserver.observe(sidebarRoot, attrOptions);
  if (sidebarRoot.parentElement && sidebarRoot.parentElement !== document.body) {
    sidebarAttrObserver.observe(sidebarRoot.parentElement, attrOptions);
    sidebarParentObserver = new MutationObserver(() => scheduleRescan());
    sidebarParentObserver.observe(sidebarRoot.parentElement, { childList: true });
  }

  if (typeof ResizeObserver === 'function') {
    sidebarResizeObserver = new ResizeObserver(() => scheduleRescan());
    sidebarResizeObserver.observe(sidebarRoot);
  }

  panel?.destroy();
  panel = null;
  panelHost = null;
  chatsList = null;
  pendingPanelRetryCount = 0;
}

function rescanSidebar() {
  // The visibilitychange listener rescans as soon as the tab returns.
  if (document.visibilityState === 'hidden') return;

  if (isSparkSurface()) {
    cleanupInjectedProjects();
    disconnectRootObserver();
    return;
  }

  const nextSidebar = findSidebarRoot() || findAnySidebarElement();
  if (!nextSidebar) {
    ensureRootObserver();
    if (pendingPanelRetryCount < PANEL_READY_RETRY_LIMIT) {
      pendingPanelRetryCount += 1;
      scheduleRescan(PANEL_READY_RETRY_MS);
    }
    return;
  }

  bindSidebarObservers(nextSidebar);
  if (sidebarRoot?.isConnected) {
    disconnectRootObserver();
  }

  if (!isExpandedSidebar(nextSidebar)) {
    cleanupInjectedProjects();
    return;
  }

  if (!ensurePanel()) {
    ensureRootObserver();
    if (pendingPanelRetryCount < PANEL_READY_RETRY_LIMIT) {
      pendingPanelRetryCount += 1;
      scheduleRescan(PANEL_READY_RETRY_MS);
    }
    return;
  }
  if (sidebarRoot?.isConnected) {
    disconnectRootObserver();
  }
  pendingPanelRetryCount = 0;
  ensureChatsList();
  if (sidebarRoot) {
    const index = buildSidebarIndex(sidebarRoot);
    ensureNativeRowsDraggable(sidebarRoot, chatsList, index);
    syncNativeChatsFromDom(index);
    applyNativeChatVisibility(index);
  }
  panel?.setActiveConversation(getConversationId(window.location.href));
  renderPanelIfChanged();
}

function installLifecycleRescans() {
  window.addEventListener('pageshow', () => scheduleRescan(0));
  window.addEventListener('focus', () => scheduleRescan(0));
  window.addEventListener('resize', () => scheduleRescan(), { passive: true });
  onSpaNavigation(() => {
    panel?.setActiveConversation(getConversationId(window.location.href));
    if (!sidebarRoot?.isConnected) {
      ensureRootObserver();
    }
    scheduleRescan(0);
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      scheduleRescan(0);
    }
  });
}

function ensurePanel() {
  if (!sidebarRoot) return false;
  if (!isExpandedSidebar(sidebarRoot)) return false;
  const chats = findChatsSection(sidebarRoot);
  const { host, shadow, overlayShadow } = injectProjectsSection(sidebarRoot, chats);

  if (!panel || panelHost !== host) {
    panel?.destroy();
    panel = createProjectsPanel({
      shadow,
      overlayShadow,
      onSaveProject: handleSaveProject,
      onToggleProjectPin: handleToggleProjectPin,
      onToggleProjectExpand: handleToggleProjectExpand,
      onDeleteProject: handleDeleteProject,
      onToggleCollapse: handleToggleCollapse,
      onRemoveChatFromProject: (conversationId) => handleMoveChat(conversationId, null),
      onMoveChatToProject: (conversationId, projectId) => handleMoveChat(conversationId, projectId),
      onAddSubfolder: (parentId) => {
        state.collapsedProjectIds.delete(parentId);
        renderPanelIfChanged();
        panel?.openCreateModal(parentId);
      },
      onEditDetails: (project) => panel?.openWorkspaceDrawer(project),
      onAddCurrentChat: (projectId) => {
        handleAddCurrentChat(projectId).catch((error) =>
          console.warn('[gemini-projects] add current chat failed', error)
        );
      },
      onMoveProject: (projectId, targetParentId) => {
        handleMoveProject(projectId, targetParentId).catch((error) =>
          console.warn('[gemini-projects] move project failed', error)
        );
      },
      onNewChat: (projectId) => handleNewChatInProject(projectId),
      onNavigateToChat: (conversationId, projectId) => {
        panel?.setActiveConversation(conversationId);
        if (projectId) {
          activeProjectId = projectId;
          panel?.setActiveProject(projectId);
        }
        if (conversationId) {
          const chat = state.chatIndex.get(conversationId);
          if (chat?.projectId) {
            activeProjectId = chat.projectId;
            panel?.setActiveProject(chat.projectId);
          }
        }
      },
      onChatMenuOpen: (conversationId, anchorRect) => {
        handlePanelChatMenu(conversationId, anchorRect).catch((error) =>
          console.warn('[gemini-projects] panel chat menu failed', error)
        );
      }
    });
    panelHost = host;
    panel.setActiveConversation(getConversationId(window.location.href));
    // Gemini replaces the sidebar's internal scroll region when switching
    // between Chat and Spark while preserving the outer bard-sidenav node.
    // A new host always needs an initial render even when state is unchanged.
    lastRenderKey = '';
    refreshSyncStatusBadge();
    void refreshAccountNotice();
  }

  if (!chatMenuHandle || chatMenuOverlayShadow !== overlayShadow) {
    chatMenuHandle = attachChatMenuEnhancer({
      getChatProjectId: (conversationId) => state.chatIndex.get(conversationId)?.projectId ?? null,
      getProjectName: (projectId) => state.projects.find((item) => item.id === projectId)?.name ?? '',
      onPickTarget: (conversationId, mode) => panel?.openTargetPicker(conversationId, mode),
      onRemoveChat: (conversationId) => {
        handleMoveChat(conversationId, null).catch((error) =>
          console.warn('[gemini-projects] remove from menu failed', error)
        );
      },
      onToggleChatPin: (conversationId, isPinned) => {
        handleSetChatPinned(conversationId, isPinned).catch((error) =>
          console.warn('[gemini-projects] chat pin sync failed', error)
        );
      },
      onMenuClosed: () => scheduleRescan(0),
      onFallbackMenu: (conversationId, anchorRect) => panel?.showChatMenuFallback(conversationId, anchorRect)
    });
    chatMenuOverlayShadow = overlayShadow;
  }
  return true;
}

/**
 * Chat kebab inside the projects panel: reuse Gemini's native context menu
 * (rename / pin / delete / share all keep working) and augment it with the
 * extension's own items. Falls back to the extension menu when the native
 * menu cannot be opened (for example when the native row was deleted).
 */
async function handlePanelChatMenu(conversationId: string, anchorRect: DOMRect): Promise<void> {
  if (chatMenuHandle) {
    try {
      const opened = await chatMenuHandle.openNativeChatMenu(conversationId, anchorRect);
      if (opened) return;
    } catch (error) {
      console.warn('[gemini-projects] native chat menu failed', error);
    }
  }
  panel?.showChatMenuFallback(conversationId, anchorRect);
}

async function handleSetChatPinned(conversationId: string, isPinned: boolean): Promise<void> {
  // The icon may need a moment to follow; only a newly seen icon counts again.
  unpinDetector.forget(conversationId);
  const existing = state.chatIndex.get(conversationId);
  if (existing && existing.isPinned !== isPinned) {
    state.chatIndex.set(conversationId, { ...existing, isPinned, updatedAt: Date.now() });
    renderPanelIfChanged();
  }
  try {
    const accountHash = await resolveActiveAccountHash();
    const next = await setWorkspaceChatPinned(accountHash, conversationId, isPinned);
    applyStoredState(next);
    // Pinning can make Gemini re-render/relocate the row (e.g. into its pinned
    // group); re-apply hiding right away so a chat inside a project/folder
    // never leaves its pin marker behind in the All list.
    applyNativeChatVisibility();
    renderPanelIfChanged();
  } catch (error) {
    console.warn('[gemini-projects] setChatPinned failed', error);
  }
}

function ensureChatsList() {
  if (!sidebarRoot) return;
  const header = findChatsSection(sidebarRoot);
  if (!header) {
    chatsHeader = null;
    chatsList = null;
    chatsObserver?.disconnect();
    return;
  }
  chatsHeader = header;

  const list = findChatsListContainer(header);
  if (!list) {
    chatsList = null;
    chatsObserver?.disconnect();
    return;
  }
  if (list === chatsList) return;

  chatsList = list;
  chatsObserver?.disconnect();
  chatsObserver = new MutationObserver((mutations) => {
    if (mutations.some((mutation) => isRelevantChatsMutation(mutation))) {
      scheduleRescan();
    }
  });
  chatsObserver.observe(chatsList, { childList: true, subtree: true });
}

function syncNativeChatsFromDom(index: SidebarIndex) {
  if (!chatsList) {
    state.nativeConversationIds = new Set();
    state.nativeChatsReady = false;
    return;
  }

  const { updates, conversationIds: nativeConversationIds } = scanNativeChats(chatsList, state.chatIndex, index);
  state.nativeConversationIds = nativeConversationIds;
  state.nativeChatsReady = nativeConversationIds.size > 0;

  if (pendingNewChatProjectId && !getConversationId(window.location.href)) {
    if (!pendingNewChatPreExistingIds) {
      pendingNewChatPreExistingIds = new Set(state.chatIndex.keys());
    }
    for (const id of nativeConversationIds) {
      pendingNewChatPreExistingIds.add(id);
    }
  }

  // Without a recognized account an unpin could not be saved.
  if (sidebarRoot && getAccountState() !== 'unknown') {
    const { unpinned, pending } = unpinDetector.scan(sidebarRoot, index);
    for (const conversationId of unpinned) {
      if (state.chatIndex.get(conversationId)?.isPinned) {
        void handleSetChatPinned(conversationId, false);
      }
    }
    for (const chat of updates) {
      if (unpinned.has(chat.conversationId)) chat.isPinned = false;
    }
    // Nothing else may change the sidebar, so ask for the second look.
    if (pending) scheduleRescan();
  }

  if (!updates.length) return;

  const persistedUpdates: ChatRef[] = [];
  for (const chat of updates) {
    const existing = state.chatIndex.get(chat.conversationId);
    const nextChat: ChatRef = {
      ...chat,
      projectId: existing?.projectId ?? chat.projectId,
      updatedAt: existing?.updatedAt ?? Date.now()
    };
    state.chatIndex.set(chat.conversationId, nextChat);

    if (nextChat.projectId != null || nextChat.isPinned === true) {
      if (
        !existing ||
        existing.title !== nextChat.title ||
        existing.isPinned !== nextChat.isPinned ||
        existing.projectId !== nextChat.projectId ||
        existing.lastUrl !== nextChat.lastUrl
      ) {
        persistedUpdates.push(nextChat);
      }
    }
  }

  // Gemini's own pins are mirrored again once the account is recognized.
  if (persistedUpdates.length > 0 && getAccountState() !== 'unknown') {
    resolveActiveAccountHash()
      .then((accountHash) => upsertWorkspaceChatRefs(accountHash, persistedUpdates))
      .then((next) => {
        applyStoredState(next);
        applyNativeChatVisibility();
        renderPanelIfChanged();
      })
      .catch(() => undefined);
  }
}

function applyNativeChatVisibility(index?: SidebarIndex) {
  if (!sidebarRoot) return;
  applySidebarChatVisibility(sidebarRoot, state.chatIndex, index);
}

function installChatDragSources() {
  document.addEventListener('dragstart', (event) => {
    const target = event.target as HTMLElement | null;
    // Panel rows are inside a closed shadow root; the panel fills in their data.
    if (!target || target.id === 'gemini-projects-host') return;
    const conversationId =
      getConversationId(target as Element) || getConversationIdFromChatRow(target);
    if (!conversationId) return;
    try {
      event.dataTransfer?.setData(CHAT_DRAG_MIME, conversationId);
      event.dataTransfer?.setData('text/plain', conversationId);
      if (event.dataTransfer) event.dataTransfer.effectAllowed = 'copyMove';
    } catch {
      // Some engines restrict dataTransfer writes; the drop handler tolerates it.
    }
  }, true);
}

async function handleSaveProject(project: Project) {
  try {
    const accountHash = await resolveActiveAccountHash();
    const next = await upsertWorkspaceProject(accountHash, project);
    applyStoredState(next);
    if (project.parentId) state.collapsedProjectIds.delete(project.parentId);
    if (project.kind === 'folder') state.collapsedProjectIds.delete(project.id);
    persistCollapsedFolders(getActiveAccountHash());
    renderPanelIfChanged();
  } catch (error) {
    if (errorName(error) === 'VaultLockedError') {
      applyVaultLockedNotice();
      return;
    }
    console.error('[gemini-projects] save project failed:', errorMessage(error), '\n', errorStack(error));
    panel?.showToast('Could not save. Details in the console.');
  }
}

async function handleAddCurrentChat(projectId: string) {
  const conversationId = getConversationId(window.location.href);
  if (!conversationId) {
    panel?.showToast('Open a chat first, then use "Add current chat".');
    return;
  }
  state.collapsedProjectIds.delete(projectId);
  persistCollapsedFolders(getActiveAccountHash());
  await handleMoveChat(conversationId, projectId);
  panel?.showToast('Chat added to project');
}

function handleToggleProjectExpand(projectId: string) {
  if (state.collapsedProjectIds.has(projectId)) {
    state.collapsedProjectIds.delete(projectId);
  } else {
    state.collapsedProjectIds.add(projectId);
  }
  persistCollapsedFolders(getActiveAccountHash());
  renderPanelIfChanged();
}

async function handleMoveProject(projectId: string, targetParentId: string | null) {
  try {
    const project = state.projects.find((item) => item.id === projectId);
    if (!project) return;
    if ((project.parentId ?? null) === targetParentId) return;

    if (targetParentId) {
      state.collapsedProjectIds.delete(targetParentId);
    }
    const siblings = state.projects.filter((item) => (item.parentId ?? null) === targetParentId);
    const order = siblings.reduce((max, item) => Math.max(max, item.order), -1) + 1;

    const next: Project = {
      ...project,
      parentId: targetParentId,
      order,
      sortIndex: order,
      updatedAt: Date.now()
    };
    const accountHash = await resolveActiveAccountHash();
    const stored = await upsertWorkspaceProject(accountHash, next);
    applyStoredState(stored);
    persistCollapsedFolders(getActiveAccountHash());
    renderPanelIfChanged();
    panel?.showToast('Project moved');
  } catch (error) {
    console.error('[gemini-projects] project move failed:', errorMessage(error), '\n', errorStack(error));
    panel?.showToast('Could not move project. Details in the console.');
  }
}

/** Creates a brand-new chat inside a project; the conversation is auto-assigned. */
function handleNewChatInProject(projectId: string): void {
  // Also when the start page is already open and no navigation follows.
  resetInstructionState();
  pendingNewChatProjectId = projectId;
  pendingNewChatPreExistingIds = new Set([
    ...state.chatIndex.keys(),
    ...state.nativeConversationIds
  ]);
  savePendingNewChat(projectId, pendingNewChatPreExistingIds);
  state.collapsedProjectIds.delete(projectId);
  persistCollapsedFolders(getActiveAccountHash());
  renderPanelIfChanged();
  // The pending project is not part of the render key.
  refreshInstructionsButton();
  navigateToNewChat();
  panel?.showToast('Opening new chat in project…');
}

function navigateToNewChat(): void {
  // A bare `/app` URL drops the `/u/<n>/` account prefix, so Google resolves
  // it to the browser profile's default account: a full page reload that
  // switches the active Google account. Gemini's native new-chat button gets
  // away with href="/app" because it is handled by SPA routing; a hard
  // navigation must re-apply the account scope of the current page.
  const url = new URL(withActiveAccountScope('/app'), window.location.origin);
  // Compare pathnames (not full hrefs) so unrelated query/hash differences do
  // not trigger a pointless reload when a blank chat is already open.
  if (window.location.pathname !== url.pathname) {
    window.location.assign(url.href);
  }
}

async function handleToggleProjectPin(projectId: string, isPinned: boolean) {
  try {
    const accountHash = await resolveActiveAccountHash();
    const next = await setWorkspaceProjectPinned(accountHash, projectId, isPinned);
    applyStoredState(next);
    renderPanelIfChanged();
  } catch (error) {
    console.error('[gemini-projects] pin toggle failed:', errorMessage(error), '\n', errorStack(error));
    panel?.showToast('Could not update pin. Details in the console.');
  }
}

function handleToggleCollapse(section: 'projects' | 'folders', collapsed: boolean) {
  if (section === 'projects') {
    state.uiPrefs.projectsCollapsed = collapsed;
  } else {
    state.uiPrefs.foldersCollapsed = collapsed;
  }
  resolveActiveAccountHash()
    .then((accountHash) => setLocalUiPrefs(accountHash, { [section === 'projects' ? 'projectsCollapsed' : 'foldersCollapsed']: collapsed }))
    .catch((error) => console.warn('[gemini-projects] ui prefs persist failed', error));
  renderPanelIfChanged();
}

async function handleDeleteProject(projectId: string) {
  try {
    const accountHash = await resolveActiveAccountHash();
    const next = await deleteWorkspaceProject(accountHash, projectId);
    applyStoredState(next);
    state.collapsedProjectIds.delete(projectId);
    persistCollapsedFolders(getActiveAccountHash());
    applyNativeChatVisibility();
    renderPanelIfChanged();
  } catch (error) {
    console.error('[gemini-projects] delete project failed:', errorMessage(error), '\n', errorStack(error));
    panel?.showToast('Could not delete. Details in the console.');
  }
}

async function handleMoveChat(conversationId: string, projectId: string | null) {
  try {
    const metadata = resolveChatMetadata(conversationId);
    const accountHash = await resolveActiveAccountHash();
    const next = await moveWorkspaceChat(accountHash, conversationId, projectId, metadata);
    applyStoredState(next);
    if (projectId) {
      state.collapsedProjectIds.delete(projectId);
      persistCollapsedFolders(getActiveAccountHash());
    }
    applyNativeChatVisibility();
    renderPanelIfChanged();
  } catch (error) {
    console.error('[gemini-projects] chat move failed:', errorMessage(error), '\n', errorStack(error));
  }
}

function resolveChatMetadata(conversationId: string): {
  title: string;
  lastUrl: string;
  isPinned?: boolean;
} {
  const existing = state.chatIndex.get(conversationId);
  const existingTitle = existing?.title && existing.title !== 'Untitled chat' ? existing.title : '';
  if (existingTitle && existing?.lastUrl) {
    return {
      title: existingTitle,
      lastUrl: normalizeCanonicalChatUrl(existing.lastUrl, conversationId),
      isPinned: existing.isPinned
    };
  }

  const link = findNativeLinkByConversationId(conversationId);
  if (link) {
    const row = chatsList ? findChatRowElement(link, chatsList) : link;
    const scrapedTitle = normalizeTitle(link.textContent || row?.textContent || '');
    return {
      title: existingTitle || scrapedTitle || 'Untitled chat',
      lastUrl: normalizeCanonicalChatUrl(existing?.lastUrl || link.href, conversationId),
      isPinned: existing?.isPinned ?? detectNativePinned((row || link) as HTMLElement)
    };
  }

  // The chat is not listed in the sidebar (e.g. it lives under another
  // account context or the sidebar failed to render). Fall back to the
  // current URL and the document title so the assignment still works.
  const fallbackTitle = normalizeTitle(document.title.replace(/\s*[-–—|]\s*Gemini.*$/i, ''));
  return {
    title: existingTitle || fallbackTitle || 'Untitled chat',
    lastUrl: normalizeCanonicalChatUrl(existing?.lastUrl || window.location.pathname, conversationId),
    isPinned: existing?.isPinned ?? false
  };
}

function findNativeLinkByConversationId(conversationId: string): HTMLAnchorElement | null {
  const roots: ParentNode[] = [chatsList, sidebarRoot, document].filter(Boolean) as ParentNode[];
  for (const root of roots) {
    const link = collectNativeChatLinks(root).find((candidate) => getLinkConversationId(candidate) === conversationId);
    if (link) return link;
  }
  return null;
}

function installNativeHideStyle() {
  if (document.getElementById('gp-native-hide-style')) return;
  const style = document.createElement('style');
  style.id = 'gp-native-hide-style';
  style.textContent = `[${HIDDEN_ATTR}="true"] { display: none !important; }`;
  document.documentElement.appendChild(style);
}

function isExpandedSidebar(sidebar: HTMLElement): boolean {
  const rect = sidebar.getBoundingClientRect();
  const style = window.getComputedStyle(sidebar);
  if (style.display === 'none' || style.visibility === 'hidden') return false;
  if (rect.width < MIN_EXPANDED_SIDEBAR_WIDTH || rect.height <= 0) return false;
  if (rect.right <= 0 || rect.left >= window.innerWidth) return false;
  return true;
}

function isSparkSurface(): boolean {
  const normalizedPath = window.location.pathname.replace(/^\/u\/\d+(?=\/|$)/, '');
  return normalizedPath === '/spark' || normalizedPath.startsWith('/spark/');
}

function cleanupInjectedProjects() {
  panel?.destroy();
  panel = null;
  panelHost = null;
  chatMenuOverlayShadow = null;
  chatsList = null;
  state.nativeConversationIds = new Set();
  state.nativeChatsReady = false;
  lastRenderKey = '';
  document.getElementById('gemini-projects-host')?.remove();
  document.getElementById('gemini-projects-overlay')?.remove();
  document.querySelectorAll<HTMLElement>(`[${HIDDEN_ATTR}]`).forEach((node) => node.removeAttribute(HIDDEN_ATTR));
  if (!sidebarRoot?.isConnected) {
    disconnectSidebarObservers();
    sidebarRoot = null;
    ensureRootObserver();
  }
}

function isRelevantChatsMutation(mutation: MutationRecord): boolean {
  if (mutation.target instanceof HTMLElement && mutation.target.closest('#gemini-projects-host')) {
    return false;
  }
  return Array.from(mutation.addedNodes).some(nodeHasConversationLink) ||
    Array.from(mutation.removedNodes).some(nodeHasConversationLink);
}

function nodeHasConversationLink(node: Node): boolean {
  if (!(node instanceof Element)) return false;
  if (node.closest('#gemini-projects-host')) return false;
  if (node instanceof HTMLAnchorElement && getLinkConversationId(node)) return true;
  return Boolean(Array.from(node.querySelectorAll<HTMLAnchorElement>('a[href]')).find((link) => getLinkConversationId(link)));
}

/** Renders only when something visible changed; clear `lastRenderKey` to force it. */
function renderPanelIfChanged() {
  if (!panel) return;
  const key = getRenderKey();
  if (key === lastRenderKey) return;
  lastRenderKey = key;
  panel.render(state);
  refreshInstructionsButton();
}

function getRenderKey(): string {
  const projects = state.projects
    .map((project) =>
      [
        project.id,
        project.name,
        project.icon,
        project.color || '',
        project.sortIndex,
        project.isPinned === true,
        project.kind,
        project.parentId ?? '',
        project.systemPrompt ? 1 : 0,
        project.notes ? 1 : 0
      ].join(':')
    )
    .join('|');
  const chats = Array.from(state.chatIndex.values())
    .filter((chat) => chat.projectId)
    .map((chat) => {
      const missing = state.nativeChatsReady && !state.nativeConversationIds.has(chat.conversationId);
      return `${chat.conversationId}:${chat.title}:${chat.projectId}:${chat.lastUrl || ''}:${chat.updatedAt}:${chat.isPinned ? 1 : 0}:${missing}`;
    })
    .sort()
    .join('|');
  const activeConversationId = getConversationId(window.location.href) ?? '';
  return `${activeConversationId}|${state.uiPrefs.projectsCollapsed}|${state.uiPrefs.foldersCollapsed}|${Array.from(state.collapsedProjectIds).sort().join(',')}|${projects}|${chats}`;
}

function runStage(name: string, fn: () => void) {
  try {
    fn();
  } catch (error) {
    console.error(`[gemini-projects] stage failed: ${name}`, error);
  }
}

bootstrap().catch((error) => {
  console.error('[gemini-projects] bootstrap failed:', errorMessage(error), '\n', errorStack(error));
});
