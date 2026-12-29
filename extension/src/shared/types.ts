export const PROJECT_ICONS = [
  'investing',
  'homework',
  'writing',
  'travel',
  'health',
  'coding',
  'research',
  'default',
  'phone',
  'pen',
  'terminal',
  'music',
  'popcorn',
  'palette',
  'flower',
  'lotus',
  'briefcase',
  'chart',
  'apple',
  'dumbbell',
  'notebook',
  'scale',
  'globe',
  'airplane',
  'world',
  'paw',
  'people',
  'beaker',
  'clover',
  'heart'
] as const;

export type ProjectIcon = (typeof PROJECT_ICONS)[number];

export type ProjectKind = 'project' | 'folder';

export interface Project {
  id: string;
  name: string;
  /** Distinguishes root projects from nested subfolders. */
  kind: ProjectKind;
  /** null indicates a top-level container; a UUID points to the parent project or folder. */
  parentId: string | null;
  /** Custom instructions injected for chats in this project (ChatGPT/Claude-style). */
  systemPrompt?: string;
  /** Freeform markdown notes attached to the workspace. */
  notes?: string;
  icon: ProjectIcon;
  color?: string;
  /** Chat ids attached directly to this project/folder (hierarchical model). */
  chatIds?: string[];
  isPinned?: boolean;
  createdAt: number;
  updatedAt: number;
  /** Legacy flat sort position; kept for backward compatibility with schema v1 data. */
  sortIndex: number;
  /** Sort position within the current hierarchy level. */
  order: number;
}

export interface TagMeta {
  name: string;
  color: string;
}

export interface PromptTemplate {
  id: string;
  title: string;
  content: string;
  tags: string[];
  createdAt: number;
  updatedAt: number;
  usageCount?: number;
  lastUsedAt?: number;
  isFavorite?: boolean;
}

/** Schema version of the hierarchical, account-partitioned workspace model. */
export const WORKSPACE_SCHEMA_VERSION = 4;

/** Item ids mapped to the time of their deletion, so deletions survive merges. */
export interface DeletionRecords {
  projects: Record<string, number>;
  /** Removed from a project or unpinned. */
  chats: Record<string, number>;
  prompts: Record<string, number>;
}

/** The last synced state: `updatedAt` per item id, and the color per tag. */
export interface SyncBase {
  projects: Record<string, number>;
  chats: Record<string, number>;
  prompts: Record<string, number>;
  tags: Record<string, string>;
}

export type ConflictItemType = 'project' | 'chat' | 'prompt';

/** An item two devices changed differently. */
export interface ConflictItem {
  type: ConflictItemType;
  id: string;
  name: string;
}

export interface WorkspacePayload {
  /** 2 = hierarchical project model; 3 = adds chat index + UI prefs; 4 = adds deletion records. */
  schemaVersion: number;
  /** SHA-256 hash of the raw Google account identifier. */
  accountId: string;
  /** Monotonic revision counter for sync concurrency. */
  version: number;
  /** Epoch timestamp in milliseconds. */
  updatedAt: number;
  /** Dictionary of projects and subfolders keyed by id. */
  projects: Record<string, Project>;
  /** Prompt library items synced in the same envelope. */
  prompts: PromptTemplate[];
  /** Presentation metadata (tag colors) for the prompt library. */
  tagMeta?: Record<string, TagMeta>;
  /**
   * Per-account chat index (schema v3). Keyed by conversation id so chat
   * titles, pin state and project assignments travel inside the same synced
   * envelope. Optional so schema v2 payloads keep validating.
   */
  chats?: Record<string, ChatRef>;
  /** Sidebar section collapse preferences (schema v3). */
  uiPrefs?: UiPrefs;
  /** Deleted items (schema v4); entries expire after 90 days. */
  deleted?: DeletionRecords;
}

export interface ChatRef {
  conversationId: string;
  title: string;
  isPinned?: boolean;
  projectId?: string | null;
  updatedAt: number;
  lastUrl?: string;
}

export interface UiPrefs {
  projectsCollapsed: boolean;
  foldersCollapsed: boolean;
}

export interface StoredState {
  schemaVersion: number;
  projects: Project[];
  chatIndex: Record<string, ChatRef>;
  uiPrefs: UiPrefs;
  /** Set on mutation results: the stored revision this state already reflects. */
  revision?: string;
}

export interface UiState {
  createModalOpen: boolean;
  contextMenuOpen: boolean;
  pendingMoveConversationId: string | null;
}

export interface RuntimeState {
  projects: Project[];
  chatIndex: Map<string, ChatRef>;
  /**
   * Ids of projects/folders the user has explicitly collapsed. A node is
   * expanded by default and collapses when its id is present in this set.
   * Persisted per account under `collapsed_folders_${accountHash}`.
   */
  collapsedProjectIds: Set<string>;
  nativeConversationIds: Set<string>;
  nativeChatsReady: boolean;
  ui: UiState;
  uiPrefs: UiPrefs;
}

/* ------------------------------------------------------------------ *
 * Sync protocol (routed through the background CORS proxy)
 * ------------------------------------------------------------------ */

/** Connection settings for the user's self-hosted VPS sync server. */
export interface SyncConfig {
  serverUrl: string;
  apiKey: string;
}

/** Full sync configuration incl. the per-account encryption passphrase map. */
export interface SyncSettings {
  serverUrl: string;
  apiKey: string;
  /** When true every account shares one master passphrase. */
  useGlobalPassphrase: boolean;
  globalPassphrase?: string;
  /** Account-hash -> passphrase map for per-account encryption. */
  accountPassphrases: Record<string, string>;
  /** Opt-in to persist passphrases in storage.local across browser restarts. */
  rememberPassphraseOnDisk?: boolean;
  /** Timestamp of the last passphrase save so passphrase-only changes trigger storage.onChanged across tabs. */
  passphraseUpdatedAt?: number;
  /** Ephemeral per-write nonce used to ignore self-originated storage.onChanged events. */
  settingsWriteId?: string;
}

export interface SessionPassphrasePayload {
  globalPassphrase?: string;
  accountPassphrases: Record<string, string>;
}

/** Encrypted envelope pushed to / received from the server. */
export interface EncryptedSyncEnvelope {
  version: number;
  baseVersion?: number;
  ciphertext: string;
  iv: string;
  updatedAt: number;
}

/** Per-account local sync tracking metadata stored in storage.local. */
export interface SyncMeta {
  lastSyncedVersion: number;
  dirty: boolean;
  etag?: string;
  localVersion?: number;
}

/** The fixed operations that may change `sync_meta_*`. */
export type SyncMetaUpdate =
  | { op: 'markDirty'; localVersion?: number }
  | { op: 'pushed'; pushedVersion: number; etag?: string; currentVersion?: number }
  | { op: 'adopted'; version: number; localVersion?: number; etag?: string }
  | { op: 'reset'; lastSyncedVersion: number; localVersion?: number };

export interface SyncMetaUpdateMessage {
  action: 'SYNC_META_UPDATE';
  accountId: string;
  update: SyncMetaUpdate;
}

export type SyncMetaUpdateResult =
  | { ok: true; meta: SyncMeta }
  | { ok: false; error: string };

/** Full server-side blob row (GET /api/v1/sync/:accountId response). */
export interface RemoteSyncBlob extends EncryptedSyncEnvelope {
  accountId: string;
}

export interface SyncPullMessage {
  action: 'SYNC_PULL';
  accountId: string;
  serverUrl: string;
  apiKey: string;
  ifNoneMatch?: string;
}

export interface SyncPushMessage {
  action: 'SYNC_PUSH';
  accountId: string;
  serverUrl: string;
  apiKey: string;
  data: EncryptedSyncEnvelope;
  /**
   * Leave `sync_meta` and the push history untouched. Open tabs then treat the
   * upload like one from another device (used to change the passphrase).
   */
  keepMeta?: boolean;
}

export interface SyncEnqueuePushMessage {
  action: 'SYNC_ENQUEUE_PUSH';
  accountId: string;
  serverUrl: string;
  apiKey: string;
  data: EncryptedSyncEnvelope;
  delayMs: number;
}

export interface SyncFlushPushMessage {
  action: 'SYNC_FLUSH_PUSH';
  accountId?: string;
}

export interface SyncCancelPushMessage {
  action: 'SYNC_CANCEL_PUSH';
  accountId: string;
}

export interface SyncSessionGetMessage {
  action: 'SYNC_SESSION_GET';
}

export interface SyncSessionSetMessage {
  action: 'SYNC_SESSION_SET';
  payload: SessionPassphrasePayload;
}

export interface SyncSessionClearMessage {
  action: 'SYNC_SESSION_CLEAR';
}

export type SyncSessionGetResult =
  | { ok: true; data: SessionPassphrasePayload | null }
  | { ok: false; error: string };

export type SyncSessionWriteResult =
  | { ok: true; persistedInSession: boolean }
  | { ok: false; error: string };

/** One earlier version on the server, without its content. */
export interface SyncHistoryEntry {
  id: number;
  version: number;
  /** When that version was saved. */
  updatedAt: number;
  /** When a newer version replaced it on the server. */
  replacedAt: number;
  size: number;
}

export interface SyncHistoryBlob extends RemoteSyncBlob {
  id: number;
  replacedAt: number;
}

/** Without `id` the list, with it that version. Own pages only. */
export interface SyncHistoryMessage {
  action: 'SYNC_HISTORY';
  accountId: string;
  serverUrl: string;
  apiKey: string;
  id?: number;
}

export type SyncMessage =
  | SyncHistoryMessage
  | SyncMetaUpdateMessage
  | SyncPullMessage
  | SyncPushMessage
  | SyncEnqueuePushMessage
  | SyncFlushPushMessage
  | SyncCancelPushMessage
  | SyncCheckPermissionMessage
  | SyncOpenPermissionPageMessage
  | SyncSessionGetMessage
  | SyncSessionSetMessage
  | SyncSessionClearMessage
  | SyncStatusRelayMessage
  | SyncOpenSettingsPageMessage
  | SyncDataWipedMessage;

/** A tab reports a status change; the background script passes it to the other tabs. */
export interface SyncStatusRelayMessage {
  action: 'SYNC_STATUS_RELAY';
  detail: SyncStatusDetail;
}

/** Ask the background worker to open the extension's sync settings page. */
export interface SyncOpenSettingsPageMessage {
  action: 'SYNC_OPEN_SETTINGS_PAGE';
  /** Account hash of the tab that asks, if known. */
  accountId?: string;
}

/** The settings page deleted all local data; open Gemini tabs must reload. */
export interface SyncDataWipedMessage {
  action: 'SYNC_DATA_WIPED';
}

/** What the background script sends to Gemini tabs. */
export type TabMessage =
  | { action: 'SYNC_STATUS_CHANGED'; detail: SyncStatusDetail }
  | { action: 'SYNC_DATA_WIPED' };

export interface AccountChangeDetail {
  previousHash: string | null;
  newHash: string;
}

/** Ask the background worker (which owns the permissions API) whether host access is already granted for an origin. */
export interface SyncCheckPermissionMessage {
  action: 'SYNC_CHECK_PERMISSION';
  origin: string;
}

/** Ask the background worker to open the extension-origin permission prompt page for a custom sync server origin. */
export interface SyncOpenPermissionPageMessage {
  action: 'SYNC_OPEN_PERMISSION_PAGE';
  origin: string;
}

export type SyncPermissionResult =
  | { granted: true; requested?: boolean }
  | { granted: false; requested?: boolean; error?: string };

export type SyncOpenPermissionPageResult =
  | { opened: true }
  | { opened: false; error?: string };

export type SyncErrorKind =
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'permission_denied'
  | 'permission_pattern_rejected'
  | 'insecure_url'
  | 'rate_limited'
  | 'payload_too_large'
  | 'server_error'
  | 'timeout'
  | 'decryption_failed'
  | 'network_error';

export type SyncApiResponse<T> =
  | { success: true; data: T; etag?: string; notModified?: false; superseded?: boolean }
  | { success: true; notModified: true; etag?: string }
  | {
      success: false;
      error: SyncErrorKind;
      serverState?: RemoteSyncBlob;
      status?: number;
      message?: string;
      retryAfterSeconds?: number;
    };

/* ------------------------------------------------------------------ *
 * Sync engine state
 * ------------------------------------------------------------------ */

export type SyncStatus = 'idle' | 'unconfigured' | 'locked' | 'syncing' | 'synced' | 'conflict' | 'error' | 'offline';

export type SyncResolution = 'keep_local' | 'keep_remote' | 'merge';

export interface SyncConflictDetail {
  localState: WorkspacePayload;
  remoteState: WorkspacePayload;
  /** Items changed on both sides. Without it the choice applies to the whole workspace. */
  items?: ConflictItem[];
}

export interface SyncStatusDetail {
  accountId: string;
  status: SyncStatus;
  message?: string;
}

/**
 * The background service worker owns only the sync CORS proxy; all workspace
 * state lives in the account-partitioned (and locally encrypted) workspace and
 * is mutated directly by the content script that resolved the active account.
 */