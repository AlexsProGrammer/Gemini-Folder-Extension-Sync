import {
  ChatRef,
  Project,
  PromptTemplate,
  SessionPassphrasePayload,
  StoredState,
  SyncBase,
  SyncResolution,
  WORKSPACE_SCHEMA_VERSION,
  SyncConfig,
  SyncMeta,
  SyncMetaUpdate,
  SyncMetaUpdateResult,
  SyncSessionGetResult,
  SyncSessionWriteResult,
  SyncSettings,
  TagMeta,
  UiPrefs,
  WorkspacePayload
} from './types';
import type { KdfParams, KdfStore } from './crypto';
import {
  errorName,
  isWipedSinceLoad,
  runtimeSendMessage,
  sanitizeStorageValue,
  storageLocalGet,
  storageLocalRemove,
  storageLocalSet
} from './webext';
import { normalizeChatIndex, parseWorkspace } from './schemas';
import { applySyncMetaUpdate, normalizeSyncMeta } from './syncMeta';
import { emptyDeletionRecords, toSyncBase, trackChanges } from './merge';
import { normalizeServerUrl } from './serverOrigin';
import { requestCancelPendingPush } from './syncClient';
import { emit, on } from './eventBus';
import { getRawIdentifierForHash, isFallbackAccountHash, normalizeCanonicalChatUrl } from './account';
import { isLocalVaultEnvelope, openWorkspaceEnvelope, sealWorkspaceEnvelope, VaultLockedError, type LocalVaultEnvelope, type VaultMeta } from './vault';

export const STORAGE_KEY = 'gemini_projects_v1';
export const CURRENT_SCHEMA_VERSION = 1;

export { WORKSPACE_SCHEMA_VERSION };
/** Legacy prompt library key used by schema v1. */
export const LEGACY_PROMPTS_KEY = 'gp_prompts_store';
/** Legacy unpartitioned active-project pointer. */
export const LEGACY_ACTIVE_PROJECT_KEY = 'activeProjectId';
/** Generic legacy keys supported for cross-source migration. */
export const LEGACY_GENERIC_PROJECTS_KEY = 'projects';
export const LEGACY_GENERIC_PROMPTS_KEY = 'gemini_prompts';
/**
 * Global one-time gate: the first account that migrates claims the legacy
 * unpartitioned data; every other account starts with an isolated workspace.
 */
export const LEGACY_MIGRATION_GATE_KEY = 'gemini_workspace_legacy_migrated';

export function getWorkspaceKey(accountHash: string): string {
  return `workspace_${accountHash}`;
}

export function getSyncMetaKey(accountHash: string): string {
  return `sync_meta_${accountHash}`;
}

export async function getSyncMeta(accountHash: string): Promise<SyncMeta> {
  const key = getSyncMetaKey(accountHash);
  const result = await storageLocalGet<Record<string, unknown>>([key]);
  return normalizeSyncMeta(result[key]);
}

/**
 * Asks the background script, the only regular writer of `sync_meta_*`, to
 * apply one operation. Without an answer only `dirty` is set here, so the worst
 * case is one unnecessary upload.
 */
export async function updateSyncMeta(accountHash: string, update: SyncMetaUpdate): Promise<SyncMeta> {
  // The background would write for a tab that outlived "Delete all data".
  if (await isWipedSinceLoad()) return getSyncMeta(accountHash);
  try {
    const result = await runtimeSendMessage<SyncMetaUpdateResult | undefined>({
      action: 'SYNC_META_UPDATE',
      accountId: accountHash,
      update
    });
    if (result?.ok) return result.meta;
  } catch (error) {
    console.warn('[gemini-projects] sync_meta update was not answered', error);
  }
  const current = await getSyncMeta(accountHash);
  if (update.op !== 'markDirty' && update.op !== 'reset') return current;
  const next = applySyncMetaUpdate(current, {
    op: 'markDirty',
    localVersion: update.localVersion
  });
  await storageLocalSet({ [getSyncMetaKey(accountHash)]: next });
  return next;
}

export async function markSyncDirty(accountHash: string, localVersion?: number): Promise<void> {
  await updateSyncMeta(accountHash, { op: 'markDirty', localVersion });
}

export function getLegacyMigrationFlagKey(accountHash: string): string {
  return `gemini_workspace_legacy_migrated_${accountHash}`;
}

export function createEmptyWorkspace(accountHash: string): WorkspacePayload {
  return {
    schemaVersion: WORKSPACE_SCHEMA_VERSION,
    accountId: accountHash,
    version: 1,
    updatedAt: Date.now(),
    projects: {},
    prompts: [],
    tagMeta: {}
  };
}

export function createEmptyState(): StoredState {
  return {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    projects: [],
    chatIndex: {},
    uiPrefs: { projectsCollapsed: false, foldersCollapsed: false }
  };
}

export function normalizeUiPrefs(raw: unknown): { projectsCollapsed: boolean; foldersCollapsed: boolean } {
  const candidate = raw && typeof raw === 'object' ? (raw as Partial<UiPrefs>) : {};
  return {
    projectsCollapsed: candidate.projectsCollapsed === true,
    foldersCollapsed: candidate.foldersCollapsed === true
  };
}

/**
 * Normalizes a raw chat index (legacy or synced) into validated ChatRefs.
 * The Xray-safe implementation lives in schemas.ts alongside parseWorkspace;
 * re-exported here for the legacy migration path.
 */
export { normalizeChatIndex };

interface LegacyPromptRecord {
  id?: unknown;
  title?: unknown;
  content?: unknown;
  tags?: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
  usageCount?: unknown;
  lastUsedAt?: unknown;
  isFavorite?: unknown;
}

interface LegacyPromptsStore {
  prompts?: Record<string, LegacyPromptRecord>;
  tagMeta?: Record<string, TagMeta>;
  version?: number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function extractLegacyProjects(storage: Record<string, unknown>): unknown[] {
  const legacyState = asRecord(storage[STORAGE_KEY]);
  const fromLegacyState = legacyState && Array.isArray(legacyState.projects)
    ? legacyState.projects
    : [];
  const fromGenericKey = Array.isArray(storage[LEGACY_GENERIC_PROJECTS_KEY])
    ? (storage[LEGACY_GENERIC_PROJECTS_KEY] as unknown[])
    : [];

  return fromLegacyState.length > 0 ? fromLegacyState : fromGenericKey;
}

function extractLegacyPrompts(storage: Record<string, unknown>): {
  prompts: LegacyPromptRecord[];
  tagMeta: Record<string, TagMeta> | null;
} {
  const promptsStore = asRecord(storage[LEGACY_PROMPTS_KEY]) as LegacyPromptsStore | null;
  const fromPromptsStore = promptsStore?.prompts && typeof promptsStore.prompts === 'object'
    ? Object.values(promptsStore.prompts)
    : [];
  const fromGenericKey = Array.isArray(storage[LEGACY_GENERIC_PROMPTS_KEY])
    ? (storage[LEGACY_GENERIC_PROMPTS_KEY] as LegacyPromptRecord[])
    : [];

  return {
    prompts: fromPromptsStore.length > 0 ? fromPromptsStore : fromGenericKey,
    tagMeta: promptsStore?.tagMeta && typeof promptsStore.tagMeta === 'object'
      ? promptsStore.tagMeta
      : null
  };
}

function toWorkspaceProject(raw: unknown, index: number): Project {
  const record = asRecord(raw) ?? {};
  const now = Date.now();
  const createdAt = typeof record.createdAt === 'number' ? record.createdAt : now;
  const updatedAt = typeof record.updatedAt === 'number' ? record.updatedAt : now;
  const sortIndex = typeof record.sortIndex === 'number' ? record.sortIndex : index;
  const chatIds = Array.isArray(record.chatIds)
    ? (record.chatIds as unknown[]).filter((id): id is string => typeof id === 'string')
    : undefined;

  return {
    id: typeof record.id === 'string' && record.id ? record.id : `legacy_project_${index}`,
    name: typeof record.name === 'string' && record.name ? record.name : 'Untitled',
    kind: 'project',
    parentId: null,
    icon: (typeof record.icon === 'string' ? record.icon : 'default') as Project['icon'],
    color: typeof record.color === 'string' ? record.color : undefined,
    ...(chatIds ? { chatIds } : {}),
    isPinned: record.isPinned === true || record.pinned === true,
    createdAt,
    updatedAt,
    sortIndex,
    order: index
  };
}

function toPromptTemplate(raw: LegacyPromptRecord, index: number): PromptTemplate {
  const now = Date.now();
  const tags = Array.isArray(raw.tags)
    ? (raw.tags as unknown[]).filter((tag): tag is string => typeof tag === 'string')
    : [];

  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id : `legacy_prompt_${index}`,
    title: typeof raw.title === 'string' && raw.title ? raw.title : 'Untitled',
    content: typeof raw.content === 'string' ? raw.content : '',
    tags,
    createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : now,
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : now,
    ...(typeof raw.usageCount === 'number' ? { usageCount: raw.usageCount } : {}),
    ...(typeof raw.lastUsedAt === 'number' ? { lastUsedAt: raw.lastUsedAt } : {}),
    ...(typeof raw.isFavorite === 'boolean' ? { isFavorite: raw.isFavorite } : {})
  };
}

const workspaceMutationQueues = new Map<string, Promise<unknown>>();

/**
 * Serializes read-modify-write workspace operations per account hash using
 * navigator.locks when available, falling back to an in-memory promise queue.
 */
export function withWorkspaceLock<T>(accountHash: string, fn: () => Promise<T>): Promise<T> {
  const lockManager = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  if (lockManager && typeof lockManager.request === 'function') {
    return lockManager.request(`gp_ws_${accountHash}`, () => fn()) as Promise<T>;
  }

    const previous = workspaceMutationQueues.get(accountHash) ?? Promise.resolve();
    const run = previous.then(fn, fn);
  const tail = run.then(() => undefined, () => undefined);
  workspaceMutationQueues.set(accountHash, tail);
  void tail.finally(() => {
    if (workspaceMutationQueues.get(accountHash) === tail) {
      workspaceMutationQueues.delete(accountHash);
    }
  });
  return run;
}

/**
 * Converts unpartitioned schema v1 data (flat projects, chat index, prompt
 * store) into a validated hierarchical WorkspacePayload for the given account
 * hash and persists it — already vault-sealed — under
 * `workspace_${accountHash}`. Legacy keys are flagged (never deleted) so
 * migration never destroys user data.
 */
async function migrateLegacyDataUnlocked(accountHash: string): Promise<WorkspacePayload> {
  const gateResult = await storageLocalGet<Record<string, unknown>>([
    LEGACY_MIGRATION_GATE_KEY,
    STORAGE_KEY,
    LEGACY_PROMPTS_KEY,
    LEGACY_ACTIVE_PROJECT_KEY,
    LEGACY_GENERIC_PROJECTS_KEY,
    LEGACY_GENERIC_PROMPTS_KEY
  ]);

  const legacyAlreadyClaimed = gateResult[LEGACY_MIGRATION_GATE_KEY] !== undefined;
  const legacyProjects = legacyAlreadyClaimed ? [] : extractLegacyProjects(gateResult);
  const legacyPrompts = legacyAlreadyClaimed
    ? { prompts: [] as LegacyPromptRecord[], tagMeta: null as Record<string, TagMeta> | null }
    : extractLegacyPrompts(gateResult);
  const legacyState = legacyAlreadyClaimed ? null : asRecord(gateResult[STORAGE_KEY]);

  const projects: Record<string, Project> = {};
  legacyProjects.forEach((raw, index) => {
    const project = toWorkspaceProject(raw, index);
    projects[project.id] = project;
  });

  const prompts = legacyPrompts.prompts.map(toPromptTemplate);
  const legacyChats = legacyState ? normalizeChatIndex(legacyState.chatIndex) : {};
  const hasMigratedData =
    legacyProjects.length > 0 ||
    prompts.length > 0 ||
    Object.keys(legacyChats).length > 0;
  const initialVersion = hasMigratedData ? 2 : 1;

  const payload = normalizeWorkspacePayload({
    schemaVersion: WORKSPACE_SCHEMA_VERSION,
    accountId: accountHash,
    version: initialVersion,
    updatedAt: Date.now(),
    projects,
    prompts,
    ...(legacyPrompts.tagMeta ? { tagMeta: legacyPrompts.tagMeta } : {}),
    // Chat assignments and sidebar preferences from the legacy unpartitioned
    // store follow their projects into the claiming account's partition.
    chats: legacyChats,
    uiPrefs: legacyState ? normalizeUiPrefs(legacyState.uiPrefs) : undefined
  }, accountHash);

  await writeWorkspaceEnvelope(accountHash, payload);
  if (hasMigratedData) {
    await markSyncDirty(accountHash, initialVersion);
  }
  await storageLocalSet({
    [getLegacyMigrationFlagKey(accountHash)]: {
      migratedAt: Date.now(),
      sourceProjects: legacyProjects.length,
      sourcePrompts: legacyPrompts.prompts.length
    }
  });
  if (!legacyAlreadyClaimed) {
    await storageLocalSet({
      [LEGACY_MIGRATION_GATE_KEY]: { migratedAt: Date.now(), claimedBy: accountHash }
    });
  }

  return payload;
}

export function migrateLegacyData(accountHash: string): Promise<WorkspacePayload> {
  return withWorkspaceLock(accountHash, () => migrateLegacyDataUnlocked(accountHash));
}

/** Fills schema-v3 defaults so callers never see missing chats/uiPrefs. */
function normalizeWorkspacePayload(payload: WorkspacePayload, accountHash: string): WorkspacePayload {
  return {
    ...payload,
    schemaVersion: WORKSPACE_SCHEMA_VERSION,
    accountId: accountHash,
    chats: payload.chats && typeof payload.chats === 'object' ? payload.chats : {},
    uiPrefs: normalizeUiPrefs(payload.uiPrefs)
  };
}

const vaultLockedNotified = new Set<string>();

function notifyVaultLocked(accountHash: string): void {
  if (vaultLockedNotified.has(accountHash)) return;
  vaultLockedNotified.add(accountHash);
  emit('gemini-workspace:vault-locked', { accountId: accountHash });
}

/**
 * Last decrypted workspace per account. Valid while the stored envelope keeps
 * the same IV. Kept as JSON so every reader gets its own mutable copy.
 */
const workspaceCache = new Map<string, { iv: string; rawIdentifier: string; json: string }>();

async function getWorkspaceUnlocked(accountHash: string, insideLock: boolean): Promise<WorkspacePayload> {
  const key = getWorkspaceKey(accountHash);
  const result = await storageLocalGet<Record<string, unknown>>([key]);
  const raw = result[key];

  if (raw !== undefined && raw !== null) {
    try {
      const rawIdentifier = await requireRawIdentifier(accountHash);
      const iv = isLocalVaultEnvelope(raw) ? raw.iv : null;
      const cached = workspaceCache.get(accountHash);
      if (cached && cached.iv === iv && cached.rawIdentifier === rawIdentifier) {
        return JSON.parse(cached.json) as WorkspacePayload;
      }
      const opened = await openWorkspaceEnvelope(accountHash, rawIdentifier, raw);
      if (opened) {
        const payload = normalizeWorkspacePayload(opened.payload, accountHash);
        if (iv) workspaceCache.set(accountHash, { iv, rawIdentifier, json: JSON.stringify(payload) });
        return payload;
      }
      throw new Error('Workspace partition was empty.');
    } catch (error) {
      if (errorName(error) === 'VaultLockedError') {
        notifyVaultLocked(accountHash);
        throw error;
      }
      // Never fall back to migration here: the partition holds real user
      // data that failed to open, and migrateLegacyData would overwrite it.
      console.warn('[gemini-projects] workspace partition failed to open', error);
      throw error;
    }
  }

  // A fallback ID belongs to nobody: it must not claim the legacy data, and
  // nothing is written until the user creates something there.
  if (await isFallbackAccountHash(accountHash)) return createEmptyWorkspace(accountHash);

  return insideLock ? migrateLegacyDataUnlocked(accountHash) : migrateLegacyData(accountHash);
}

/**
 * Loads the account-partitioned workspace. The stored form is always an
 * encrypted vault envelope; plaintext payloads from before this update are
 * accepted once and sealed on the next write.
 */
export async function getWorkspace(accountHash: string): Promise<WorkspacePayload> {
  const key = getWorkspaceKey(accountHash);
  const raw = (await storageLocalGet<Record<string, unknown>>([key]))[key];
  if (raw === undefined || raw === null || isLocalVaultEnvelope(raw)) {
    return getWorkspaceUnlocked(accountHash, false);
  }
  // Plaintext from an import or an old version: seal it now.
  return withWorkspaceLock(accountHash, () => getWorkspaceInLock(accountHash));
}

/** Reads the workspace when the caller already holds `withWorkspaceLock(accountHash, ...)`. */
export async function getWorkspaceInLock(accountHash: string): Promise<WorkspacePayload> {
  const key = getWorkspaceKey(accountHash);
  const raw = (await storageLocalGet<Record<string, unknown>>([key]))[key];
  const workspace = await getWorkspaceUnlocked(accountHash, true);
  if (raw !== undefined && raw !== null && !isLocalVaultEnvelope(raw)) {
    await writeWorkspaceEnvelope(accountHash, workspace);
  }
  return workspace;
}

/**
 * Resolves the raw account identity that owns a workspace partition. Without
 * it the vault key cannot be derived, so a missing identity is fatal for
 * encrypted partitions (plaintext/legacy partitions can still migrate).
 */
async function requireRawIdentifier(accountHash: string): Promise<string> {
  const rawIdentifier = await getRawIdentifierForHash(accountHash);
  if (!rawIdentifier) {
    throw new VaultLockedError(accountHash);
  }
  return rawIdentifier;
}

/** Cheap salt lookup: the salt is not secret, so no decryption is needed. */
async function existingVaultMeta(accountHash: string): Promise<VaultMeta | undefined> {
  const key = getWorkspaceKey(accountHash);
  const result = await storageLocalGet<Record<string, unknown>>([key]);
  const raw = result[key];
  if (isLocalVaultEnvelope(raw)) return raw.vault;
  return undefined;
}

/** Seals and persists the encrypted workspace envelope; returns its IV. */
async function writeWorkspaceEnvelope(accountHash: string, payload: WorkspacePayload): Promise<string> {
  // parseWorkspace is the Xray-safe validator: it never touches the
  // prototype chain of the (possibly cross-compartment) input.
  const validated = parseWorkspace(payload);
  const rawIdentifier = await requireRawIdentifier(accountHash);
  const meta = await existingVaultMeta(accountHash);
  const envelope = await sealWorkspaceEnvelope(accountHash, rawIdentifier, validated, meta);
  await storageLocalSet({ [getWorkspaceKey(accountHash)]: envelope });
  workspaceCache.set(accountHash, {
    iv: envelope.iv,
    rawIdentifier,
    json: JSON.stringify(normalizeWorkspacePayload(validated, accountHash))
  });
  return envelope.iv;
}

export function getLocalUiPrefsKey(accountHash: string): string {
  return `gp_ui_prefs_${accountHash}`;
}

export async function getLocalUiPrefs(accountHash: string): Promise<UiPrefs | null> {
  const key = getLocalUiPrefsKey(accountHash);
  const result = await storageLocalGet<Record<string, unknown>>([key]);
  const raw = result[key];
  if (!raw || typeof raw !== 'object') return null;
  return normalizeUiPrefs(raw);
}

export async function setLocalUiPrefs(accountHash: string, prefs: Partial<UiPrefs>): Promise<UiPrefs> {
  const existing = await getLocalUiPrefs(accountHash);
  const next = normalizeUiPrefs({ ...(existing ?? {}), ...prefs });
  await storageLocalSet({ [getLocalUiPrefsKey(accountHash)]: next });
  return next;
}

/**
 * Drops unassigned, unpinned chats from persisted workspace state and
 * normalizes `lastUrl` to an account-index-independent canonical path.
 */
function pruneWorkspaceChats(chats: Record<string, ChatRef> | undefined): Record<string, ChatRef> {
  const pruned: Record<string, ChatRef> = {};
  if (!chats || typeof chats !== 'object') return pruned;
  Object.entries(chats).forEach(([conversationId, chat]) => {
    if (!chat) return;
    if (!chat.projectId && chat.isPinned !== true) return;
    pruned[conversationId] = {
      ...chat,
      lastUrl: normalizeCanonicalChatUrl(chat.lastUrl, chat.conversationId)
    };
  });
  return pruned;
}

/** Returns the revision (envelope IV) that was written. */
export async function saveWorkspace(accountHash: string, data: WorkspacePayload): Promise<string> {
  const next: WorkspacePayload = {
    ...data,
    schemaVersion: WORKSPACE_SCHEMA_VERSION,
    accountId: accountHash,
    version: (typeof data.version === 'number' ? data.version : 0) + 1,
    updatedAt: Date.now(),
    chats: pruneWorkspaceChats(data.chats)
  };
  const validated = normalizeWorkspacePayload(next, accountHash);
  const revision = await writeWorkspaceEnvelope(accountHash, validated);
  await markSyncDirty(accountHash, validated.version);
  notifyWorkspaceSaved(accountHash, validated);
  return revision;
}

/**
 * Reconciles sync metadata after a push succeeds while holding the workspace
 * lock, preserving `dirty: true` if a concurrent local edit bumped the
 * workspace version while the network request was in flight.
 */
export function reconcileSyncMetaAfterPush(
  accountHash: string,
  pushedVersion: number,
  etag?: string
): Promise<{ stillDirty: boolean; currentVersion: number }> {
  return withWorkspaceLock(accountHash, async () => {
    const currentWorkspace = await getWorkspaceUnlocked(accountHash, true);
    await updateSyncMeta(accountHash, {
      op: 'pushed',
      pushedVersion,
      etag,
      currentVersion: currentWorkspace.version
    });
    const stillDirty = currentWorkspace.version > pushedVersion;
    return { stillDirty, currentVersion: currentWorkspace.version };
  });
}

/**
 * Seeds default prompts on a brand-new v1 workspace without bumping the
 * revision counter, marking sync dirty, or scheduling a push.
 */
export function seedWorkspacePrompts(
  accountHash: string,
  prompts: PromptTemplate[],
  tagMeta?: Record<string, TagMeta>
): Promise<boolean> {
  return withWorkspaceLock(accountHash, async () => {
    if (await isFallbackAccountHash(accountHash)) return false;
    const workspace = await getWorkspaceUnlocked(accountHash, true);
    if (workspace.version !== 1 || workspace.prompts.length > 0) {
      return false;
    }
    const seeded = normalizeWorkspacePayload({
      ...workspace,
      prompts,
      ...(tagMeta !== undefined ? { tagMeta } : {})
    }, accountHash);
    await writeWorkspaceEnvelope(accountHash, seeded);
    return true;
  });
}

/**
 * Persists a workspace payload exactly as provided, without bumping the
 * revision counter. Used by the sync engine when adopting a remote state
 * (auto-pull and conflict resolution) so server versions stay authoritative.
 * Deliberately does NOT fire the saved-listener: adopting remote data must
 * never schedule a redundant re-push.
 */
export async function putWorkspace(accountHash: string, data: WorkspacePayload): Promise<void> {
  const validated = normalizeWorkspacePayload({
    ...data,
    schemaVersion: WORKSPACE_SCHEMA_VERSION,
    accountId: accountHash
  }, accountHash);
  await writeWorkspaceEnvelope(accountHash, validated);
}

/** True when a workspace partition already exists on disk (no migration side effects). */
export async function hasWorkspace(accountHash: string): Promise<boolean> {
  const key = getWorkspaceKey(accountHash);
  const result = await storageLocalGet<Record<string, unknown>>([key]);
  return result[key] !== undefined;
}

type WorkspaceSavedListener = (accountHash: string, payload: WorkspacePayload) => void;

const workspaceSavedListeners = new Set<WorkspaceSavedListener>();

function notifyWorkspaceSaved(accountHash: string, payload: WorkspacePayload): void {
  workspaceSavedListeners.forEach((listener) => {
    try {
      listener(accountHash, payload);
    } catch (error) {
      console.warn('[gemini-projects] workspace saved listener failed', error);
    }
  });
}

/**
 * Registers a callback fired after every workspace partition write. The sync
 * engine uses this hook to debounce a remote push whenever local data changes.
 * Returns an unsubscribe function.
 */
export function onWorkspaceSaved(listener: WorkspaceSavedListener): () => void {
  workspaceSavedListeners.add(listener);
  return () => {
    workspaceSavedListeners.delete(listener);
  };
}

/* ------------------------------------------------------------------ *
 * Sync connection settings (user-configured VPS endpoint)
 * ------------------------------------------------------------------ */

export const SYNC_CONFIG_KEY = 'gemini_sync_config';

export async function getSyncConfig(): Promise<SyncConfig | null> {
  const result = await storageLocalGet<Record<string, unknown>>([SYNC_SETTINGS_KEY, SYNC_CONFIG_KEY]);
  const fromSettings = normalizeSyncConfig(result[SYNC_SETTINGS_KEY]);
  if (fromSettings) return fromSettings;

  // Fall back to the legacy pre-settings config key — but migrate it forward
  // immediately so a stale legacy entry can never shadow the user's newer
  // settings again (this shadowing caused persistent 401s after re-saving).
  const legacy = normalizeSyncConfig(result[SYNC_CONFIG_KEY]);
  if (!legacy) return null;

  const settingsRaw = result[SYNC_SETTINGS_KEY];
  if (settingsRaw && typeof settingsRaw === 'object') {
    await saveSyncSettings({
      ...(settingsRaw as Partial<SyncSettings>),
      ...legacy
    } as SyncSettings);
  } else {
    await saveSyncSettings({ ...createDefaultSyncSettings(), ...legacy });
  }
  await storageLocalRemove(SYNC_CONFIG_KEY);
  return legacy;
}

function normalizeSyncConfig(raw: unknown): SyncConfig | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Partial<SyncConfig>;
  const serverUrl = typeof candidate.serverUrl === 'string' ? candidate.serverUrl.trim().replace(/\/+$/, '') : '';
  const apiKey = typeof candidate.apiKey === 'string' ? candidate.apiKey.trim() : '';
  if (!serverUrl || !apiKey) return null;
  return { serverUrl, apiKey };
}

export async function saveSyncConfig(config: SyncConfig): Promise<void> {
  const normalized: SyncConfig = {
    serverUrl: config.serverUrl.trim().replace(/\/+$/, ''),
    apiKey: config.apiKey
  };
  await storageLocalSet({ [SYNC_CONFIG_KEY]: normalized });
}

/* ------------------------------------------------------------------ *
 * Key derivation settings of the server data (`sync_kdf_*`)
 * ------------------------------------------------------------------ */

export async function getSyncKdf(accountHash: string): Promise<KdfParams | null> {
  const key = `sync_kdf_${accountHash}`;
  const raw = (await storageLocalGet<Record<string, unknown>>([key]))[key];
  if (!raw || typeof raw !== 'object') return null;
  const { salt, rounds } = sanitizeStorageValue(raw) as Partial<KdfParams>;
  return typeof salt === 'string' && typeof rounds === 'number' ? { salt, rounds } : null;
}

export async function saveSyncKdf(accountHash: string, params: KdfParams): Promise<void> {
  if (await isWipedSinceLoad()) return;
  await storageLocalSet({ [`sync_kdf_${accountHash}`]: params });
}

export function syncKdfStore(accountHash: string): KdfStore {
  return {
    load: () => getSyncKdf(accountHash),
    save: (params) => saveSyncKdf(accountHash, params)
  };
}

/* ------------------------------------------------------------------ *
 * Sync settings (server connection + per-account passphrase map)
 * ------------------------------------------------------------------ */

export const SYNC_SETTINGS_KEY = 'gemini_sync_settings';
export const SYNC_SESSION_PASSPHRASE_KEY = 'gemini_sync_session_passphrases';

let lastLocalSettingsWriteId: string | null = null;

function generateSettingsWriteId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/**
 * Returns true when a `SYNC_SETTINGS_KEY` `storage.onChanged` event matches
 * the write most recently performed by this tab, so the tab does not clear
 * and re-derive its own freshly derived encryption key.
 */
export function isOwnSyncSettingsChange(newValue: unknown): boolean {
  if (!lastLocalSettingsWriteId || !newValue || typeof newValue !== 'object') return false;
  try {
    const sanitized = sanitizeStorageValue(newValue) as { settingsWriteId?: unknown };
    return sanitized.settingsWriteId === lastLocalSettingsWriteId;
  } catch {
    return false;
  }
}

async function readSessionPassphrases(): Promise<SessionPassphrasePayload | null> {
  try {
    const result = await runtimeSendMessage<SyncSessionGetResult>({ action: 'SYNC_SESSION_GET' });
    if (result?.ok) {
      return result.data ?? null;
    }
    console.warn('[gemini-projects] failed to read session passphrases', result?.error);
    return null;
  } catch (error) {
    console.warn('[gemini-projects] session passphrase IPC read failed', error);
    return null;
  }
}

async function writeSessionPassphrases(payload: SessionPassphrasePayload): Promise<SyncSessionWriteResult> {
  const result = await runtimeSendMessage<SyncSessionWriteResult>({
    action: 'SYNC_SESSION_SET',
    payload
  });
  if (!result?.ok) {
    throw new Error(result?.error || 'Failed to store session passphrase.');
  }
  return result;
}

/** Clears session-scoped sync passphrases held in the trusted background context. */
export async function clearSessionPassphrases(): Promise<void> {
  try {
    await runtimeSendMessage<SyncSessionWriteResult>({ action: 'SYNC_SESSION_CLEAR' });
  } catch (error) {
    console.warn('[gemini-projects] failed to clear session passphrases', error);
  }
}

function extractPassphraseMap(raw: unknown): Record<string, string> {
  const result: Record<string, string> = {};
  if (!raw || typeof raw !== 'object') return result;
  Object.entries(raw as Record<string, unknown>).forEach(([accountId, value]) => {
    if (typeof value === 'string') result[accountId] = value;
  });
  return result;
}

export function createDefaultSyncSettings(): SyncSettings {
  return {
    serverUrl: '',
    apiKey: '',
    useGlobalPassphrase: true,
    accountPassphrases: {},
    rememberPassphraseOnDisk: false
  };
}

export async function getSyncSettings(): Promise<SyncSettings> {
  const [localResult, sessionRaw] = await Promise.all([
    storageLocalGet<Record<string, unknown>>([SYNC_SETTINGS_KEY]),
    readSessionPassphrases()
  ]);
  const raw = localResult[SYNC_SETTINGS_KEY];

  const sessionGlobal = typeof sessionRaw?.globalPassphrase === 'string' ? sessionRaw.globalPassphrase : undefined;
  const sessionAccounts = extractPassphraseMap(sessionRaw?.accountPassphrases);

  if (!raw || typeof raw !== 'object') {
    const defaults = createDefaultSyncSettings();
    return {
      ...defaults,
      ...(sessionGlobal !== undefined ? { globalPassphrase: sessionGlobal } : {}),
      accountPassphrases: sessionAccounts
    };
  }

  const candidate = raw as Partial<SyncSettings>;
  const serverUrl = typeof candidate.serverUrl === 'string' ? candidate.serverUrl.trim().replace(/\/+$/, '') : '';
  const apiKey = typeof candidate.apiKey === 'string' ? candidate.apiKey : '';
  const localGlobal = typeof candidate.globalPassphrase === 'string' ? candidate.globalPassphrase : undefined;
  const localAccounts = extractPassphraseMap(candidate.accountPassphrases);
  const globalPassphrase = sessionGlobal ?? localGlobal;

  return {
    serverUrl,
    apiKey,
    useGlobalPassphrase: candidate.useGlobalPassphrase !== false,
    ...(globalPassphrase !== undefined ? { globalPassphrase } : {}),
    accountPassphrases: { ...localAccounts, ...sessionAccounts },
    rememberPassphraseOnDisk: candidate.rememberPassphraseOnDisk === true
  };
}

/** Every account this browser holds data or sync state for. */
export async function listKnownAccounts(): Promise<string[]> {
  const all = await storageLocalGet<Record<string, unknown>>(null);
  const accounts = new Set<string>();
  Object.keys(all).forEach((key) => {
    const match = /^(?:workspace|sync_meta)_([0-9a-f]{64})$/.exec(key);
    if (match) accounts.add(match[1]);
  });
  return [...accounts];
}

/** Nothing known about the old server applies to a new one: upload every account again. */
async function resetSyncStateForNewServer(): Promise<void> {
  for (const accountHash of await listKnownAccounts()) {
    await requestCancelPendingPush(accountHash);
    // The new server has never seen any of it.
    await removeSyncBase(accountHash);
    await updateSyncMeta(accountHash, { op: 'reset', lastSyncedVersion: 0 });
  }
}

export async function saveSyncSettings(settings: SyncSettings): Promise<void> {
  if (await isWipedSinceLoad()) return;
  const rememberOnDisk = settings.rememberPassphraseOnDisk === true;
  const accountPassphrases = { ...(settings.accountPassphrases ?? {}) };
  const sessionPayload: SessionPassphrasePayload = {
    ...(settings.globalPassphrase ? { globalPassphrase: settings.globalPassphrase } : {}),
    accountPassphrases
  };

  try {
    await writeSessionPassphrases(sessionPayload);
  } catch (error) {
    if (!rememberOnDisk) {
      throw error;
    }
    console.warn('[gemini-projects] session passphrase write failed while disk persistence is enabled', error);
  }

  const stored = await storageLocalGet<Record<string, unknown>>([SYNC_SETTINGS_KEY]);
  const previousUrl = (stored[SYNC_SETTINGS_KEY] as Partial<SyncSettings> | undefined)?.serverUrl;
  // Before the new URL is written, so no push reaches the new server with the old base version.
  if (previousUrl && normalizeServerUrl(previousUrl) !== normalizeServerUrl(settings.serverUrl)) {
    await resetSyncStateForNewServer();
  }

  const writeId = generateSettingsWriteId();
  lastLocalSettingsWriteId = writeId;

  const normalized: SyncSettings = {
    serverUrl: settings.serverUrl.trim().replace(/\/+$/, ''),
    apiKey: settings.apiKey,
    useGlobalPassphrase: settings.useGlobalPassphrase === true,
    rememberPassphraseOnDisk: rememberOnDisk,
    ...(rememberOnDisk && settings.globalPassphrase ? { globalPassphrase: settings.globalPassphrase } : {}),
    accountPassphrases: rememberOnDisk ? accountPassphrases : {},
    passphraseUpdatedAt: Date.now(),
    settingsWriteId: writeId
  };
  await storageLocalSet({ [SYNC_SETTINGS_KEY]: normalized });
}

/* ------------------------------------------------------------------ *
 * Feature settings (local behavior toggles, never synced)
 * ------------------------------------------------------------------ */

export const FEATURE_SETTINGS_KEY = 'gp_feature_settings';
/** Fired (with the new settings as detail) after they are persisted. */
export const FEATURE_SETTINGS_CHANGED_EVENT = 'gemini-projects:feature-settings-changed';

export interface FeatureSettings {
  /** Automatically prepend the project's system prompt & notes to messages. */
  autoApplyProjectInstructions: boolean;
  /** Show the manual "Add instructions" header button in project chats. */
  showInstructionsButton: boolean;
  /** Print [sync-debug] diagnostics to the console (default: off). */
  debugLogging: boolean;
}

export function createDefaultFeatureSettings(): FeatureSettings {
  return { autoApplyProjectInstructions: true, showInstructionsButton: false, debugLogging: false };
}

export async function getFeatureSettings(): Promise<FeatureSettings> {
  const result = await storageLocalGet<Record<string, unknown>>([FEATURE_SETTINGS_KEY]);
  const raw = result[FEATURE_SETTINGS_KEY];
  if (!raw || typeof raw !== 'object') return createDefaultFeatureSettings();
  const candidate = raw as Partial<FeatureSettings>;
  return {
    autoApplyProjectInstructions: candidate.autoApplyProjectInstructions !== false,
    showInstructionsButton: candidate.showInstructionsButton === true,
    debugLogging: candidate.debugLogging === true
  };
}

export async function saveFeatureSettings(settings: FeatureSettings): Promise<void> {
  const normalized: FeatureSettings = {
    autoApplyProjectInstructions: settings.autoApplyProjectInstructions === true,
    showInstructionsButton: settings.showInstructionsButton === true,
    debugLogging: settings.debugLogging === true
  };
  await storageLocalSet({ [FEATURE_SETTINGS_KEY]: normalized });
  setDebugLoggingEnabled(normalized.debugLogging);
  emit(FEATURE_SETTINGS_CHANGED_EVENT, normalized);
}

/* ------------------------------------------------------------------ *
 * Debug logging gate: every [sync-debug] console statement in the
 * extension runs through these helpers and stays silent unless the
 * user enabled the debug checkbox in the settings dialog.
 * ------------------------------------------------------------------ */

let debugLoggingEnabled = false;

export function setDebugLoggingEnabled(value: boolean): void {
  debugLoggingEnabled = value;
}

export function isDebugLoggingEnabled(): boolean {
  return debugLoggingEnabled;
}

/** Console.log behind the debug checkbox. */
export function debugLog(...args: unknown[]): void {
  if (debugLoggingEnabled) console.log('[sync-debug]', ...args);
}

/** Console.warn behind the debug checkbox. */
export function debugWarn(...args: unknown[]): void {
  if (debugLoggingEnabled) console.warn('[sync-debug]', ...args);
}

/**
 * Loads the debug flag from persisted feature settings (and keeps it live on
 * changes). Called once during content-script bootstrap so the gate reflects
 * the checkbox state without waiting for the settings dialog to be opened.
 */
export async function initDebugLoggingFlag(): Promise<void> {
  try {
    const settings = await getFeatureSettings();
    setDebugLoggingEnabled(settings.debugLogging);
  } catch {
    // Storage unavailable (e.g. during extension reload): keep current state.
  }
}

if (typeof window !== 'undefined') {
  on(FEATURE_SETTINGS_CHANGED_EVENT, (detail) => {
    setDebugLoggingEnabled(detail?.debugLogging === true);
  });
}

function nextSiblingOrder(workspace: WorkspacePayload, parentId: string | null): number {
  return Object.values(workspace.projects)
    .filter((project) => project.parentId === parentId)
    .reduce((max, project) => Math.max(max, project.order), -1) + 1;
}

/**
 * One change of a workspace, for a caller that holds the lock. Records what was
 * deleted and sets `updatedAt` on exactly what changed.
 */
async function mutateInLock<T>(
  accountHash: string,
  change: (workspace: WorkspacePayload) => T
): Promise<{ workspace: WorkspacePayload; revision: string; result: T }> {
  const workspace = await getWorkspaceInLock(accountHash);
  const before = JSON.parse(JSON.stringify(workspace)) as WorkspacePayload;
  const result = change(workspace);
  workspace.chats = pruneWorkspaceChats(workspace.chats);
  trackChanges(before, workspace);
  const revision = await saveWorkspace(accountHash, workspace);
  return { workspace, revision, result };
}

function mutateWorkspace<T>(
  accountHash: string,
  change: (workspace: WorkspacePayload) => T
): Promise<{ workspace: WorkspacePayload; revision: string; result: T }> {
  return withWorkspaceLock(accountHash, () => mutateInLock(accountHash, change));
}

/** `mutateWorkspace` for the helpers that return the sidebar's view. */
async function mutateState(
  accountHash: string,
  change: (workspace: WorkspacePayload) => void
): Promise<StoredState> {
  const { workspace, revision } = await mutateWorkspace(accountHash, change);
  return workspaceToStoredState(workspace, revision);
}

export async function addFolder(
  accountHash: string,
  parentId: string | null,
  name: string
): Promise<Project> {
  const { result } = await mutateWorkspace(accountHash, (workspace) => {
    const now = Date.now();
    const order = nextSiblingOrder(workspace, parentId);

    const folder: Project = {
      id: crypto.randomUUID(),
      name,
      kind: 'folder',
      parentId,
      icon: 'default',
      chatIds: [],
      createdAt: now,
      updatedAt: now,
      sortIndex: order,
      order
    };

    workspace.projects[folder.id] = folder;
    return folder;
  });
  return result;
}

const MUTABLE_PROJECT_FIELDS = [
  'name',
  'parentId',
  'systemPrompt',
  'notes',
  'color',
  'icon',
  'chatIds',
  'isPinned',
  'sortIndex',
  'order'
] as const;

export async function updateProjectMetadata(
  accountHash: string,
  id: string,
  updates: Partial<Project>
): Promise<void> {
  await mutateWorkspace(accountHash, (workspace) => {
    const existing = workspace.projects[id];
    if (!existing) {
      throw new Error(`Project not found: ${id}`);
    }

    const merged: Project = { ...existing };
    for (const field of MUTABLE_PROJECT_FIELDS) {
      if (field in updates && updates[field] !== undefined) {
        (merged as unknown as Record<string, unknown>)[field] = updates[field];
      }
    }
    workspace.projects[id] = merged;
  });
}

/* ------------------------------------------------------------------ *
 * Account-partitioned mutation helpers
 *
 * Every workspace mutation lives in the content script that resolved the
 * active account, so the browser-global legacy state is gone: all data is
 * written to (and read from) the encrypted per-account vault partition.
 * Each helper returns the derived runtime view so callers can refresh the
 * sidebar without a second read.
 * ------------------------------------------------------------------ */

/** Derives the flat runtime view the sidebar renders from a workspace. */
export function workspaceToStoredState(workspace: WorkspacePayload, revision?: string): StoredState {
  return {
    ...(revision ? { revision } : {}),
    schemaVersion: CURRENT_SCHEMA_VERSION,
    projects: Object.values(workspace.projects),
    chatIndex: { ...(workspace.chats ?? {}) },
    uiPrefs: normalizeUiPrefs(workspace.uiPrefs)
  };
}

export function upsertWorkspaceProject(
  accountHash: string,
  project: Project
): Promise<StoredState> {
  return mutateState(accountHash, (workspace) => {
    const existing = workspace.projects[project.id];
    workspace.projects[project.id] = existing ? { ...existing, ...project } : project;
  });
}

export function setWorkspaceProjectPinned(
  accountHash: string,
  projectId: string,
  isPinned: boolean
): Promise<StoredState> {
  return mutateState(accountHash, (workspace) => {
    const project = workspace.projects[projectId];
    if (!project) {
      throw new Error('Project not found');
    }
    workspace.projects[projectId] = { ...project, isPinned };
  });
}

export function deleteWorkspaceProject(
  accountHash: string,
  projectId: string
): Promise<StoredState> {
  return mutateState(accountHash, (workspace) => {
    const doomed = new Set<string>([projectId]);
    let grew = true;
    while (grew) {
      grew = false;
      Object.values(workspace.projects).forEach((item) => {
        if (item.parentId && doomed.has(item.parentId) && !doomed.has(item.id)) {
          doomed.add(item.id);
          grew = true;
        }
      });
    }

    doomed.forEach((id) => {
      delete workspace.projects[id];
    });

    const chats = workspace.chats ?? {};
    Object.keys(chats).forEach((conversationId) => {
      const chat = chats[conversationId];
      if (chat.projectId && doomed.has(chat.projectId)) {
        if (chat.isPinned) {
          chats[conversationId] = { ...chat, projectId: null };
        } else {
          delete chats[conversationId];
        }
      }
    });
  });
}

export function moveWorkspaceChat(
  accountHash: string,
  conversationId: string,
  projectId: string | null,
  metadata?: { title?: string; lastUrl?: string; isPinned?: boolean }
): Promise<StoredState> {
  return mutateState(accountHash, (workspace) => {
    const chats = workspace.chats ?? (workspace.chats = {});
    const existing = chats[conversationId];
    const isPinned = existing?.isPinned ?? metadata?.isPinned ?? false;
    if (projectId === null && !isPinned) {
      delete chats[conversationId];
      return;
    }
    const existingTitle = existing?.title?.trim();
    const resolvedTitle =
      existingTitle && existingTitle !== 'Untitled chat'
        ? existingTitle
        : metadata?.title?.trim() || existingTitle || '';
    chats[conversationId] = {
      conversationId,
      title: resolvedTitle,
      isPinned,
      projectId,
      updatedAt: Date.now(),
      lastUrl: normalizeCanonicalChatUrl(existing?.lastUrl || metadata?.lastUrl, conversationId)
    };
  });
}

export function setWorkspaceChatPinned(
  accountHash: string,
  conversationId: string,
  isPinned: boolean
): Promise<StoredState> {
  return mutateState(accountHash, (workspace) => {
    const chats = workspace.chats ?? (workspace.chats = {});
    const existing = chats[conversationId];
    if (!isPinned && !existing?.projectId) {
      delete chats[conversationId];
      return;
    }
    // A chat can be pinned before it ever gets a workspace record (e.g. pinned
    // in Gemini's sidebar and then moved into a project): create the record so
    // the pin state survives instead of being silently dropped.
    chats[conversationId] = {
      conversationId,
      title: existing?.title ?? '',
      isPinned,
      projectId: existing?.projectId ?? null,
      updatedAt: Date.now(),
      lastUrl: normalizeCanonicalChatUrl(existing?.lastUrl, conversationId)
    };
  });
}

export function upsertWorkspaceChatRefs(
  accountHash: string,
  chats: ChatRef[]
): Promise<StoredState> {
  return mutateState(accountHash, (workspace) => {
    const index = workspace.chats ?? (workspace.chats = {});
    chats.forEach((chat) => {
      const existing = index[chat.conversationId];
      const nextProjectId = chat.projectId ?? existing?.projectId ?? null;
      const nextPinned = typeof chat.isPinned === 'boolean' ? chat.isPinned : (existing?.isPinned ?? false);
      if (!nextProjectId && !nextPinned) {
        delete index[chat.conversationId];
        return;
      }
      index[chat.conversationId] = {
        conversationId: chat.conversationId,
        title: chat.title || existing?.title || '',
        isPinned: nextPinned,
        projectId: nextProjectId,
        updatedAt: chat.updatedAt ?? existing?.updatedAt ?? Date.now(),
        lastUrl: normalizeCanonicalChatUrl(chat.lastUrl ?? existing?.lastUrl, chat.conversationId)
      };
    });
  });
}

export function updateWorkspaceUiPrefs(
  accountHash: string,
  prefs: Partial<UiPrefs>
): Promise<StoredState> {
  return mutateState(accountHash, (workspace) => {
    workspace.uiPrefs = { ...normalizeUiPrefs(workspace.uiPrefs), ...prefs };
  });
}

export interface PromptLibraryDraft {
  prompts: PromptTemplate[];
  tagMeta?: Record<string, TagMeta>;
}

/**
 * Changes the prompt library as it is stored now, so edits made in other tabs
 * are kept. Returns the saved workspace.
 */
export async function mutateWorkspacePrompts(
  accountHash: string,
  change: (library: PromptLibraryDraft) => void
): Promise<WorkspacePayload> {
  const { workspace } = await mutateWorkspace(accountHash, (draft) => {
    const library: PromptLibraryDraft = { prompts: draft.prompts, tagMeta: draft.tagMeta };
    change(library);
    draft.prompts = library.prompts;
    draft.tagMeta = library.tagMeta;
  });
  return workspace;
}

/* ------------------------------------------------------------------ *
 * Last synced state (`sync_base_*`)
 * ------------------------------------------------------------------ */

export function getSyncBaseKey(accountHash: string): string {
  return `sync_base_${accountHash}`;
}

export async function getSyncBase(accountHash: string): Promise<SyncBase | null> {
  const key = getSyncBaseKey(accountHash);
  const raw = (await storageLocalGet<Record<string, unknown>>([key]))[key] as Partial<SyncBase> | undefined;
  if (!raw || typeof raw !== 'object') return null;
  return {
    projects: { ...raw.projects },
    chats: { ...raw.chats },
    prompts: { ...raw.prompts },
    tags: { ...raw.tags }
  };
}

/** `workspace` must be a state the server confirmed. */
export async function saveSyncBase(accountHash: string, workspace: WorkspacePayload): Promise<void> {
  await storageLocalSet({ [getSyncBaseKey(accountHash)]: toSyncBase(workspace) });
}

export async function removeSyncBase(accountHash: string): Promise<void> {
  await storageLocalRemove(getSyncBaseKey(accountHash));
}

/* ------------------------------------------------------------------ *
 * Safety copies taken before a conflict decision
 * ------------------------------------------------------------------ */

const SAFETY_KEY_PREFIX = 'workspace_safety_';
const MAX_SAFETY_COPIES = 3;

/** What a safety copy was taken before. */
export type SafetyReason = SyncResolution | 'restore';

export interface SafetyCopy {
  savedAt: number;
  resolution: SafetyReason;
  /** Encrypted like the workspace itself. */
  envelope: LocalVaultEnvelope;
}

async function readSafetyCopies(accountHash: string): Promise<SafetyCopy[]> {
  const key = `${SAFETY_KEY_PREFIX}${accountHash}`;
  const raw = (await storageLocalGet<Record<string, unknown>>([key]))[key];
  return Array.isArray(raw)
    ? (raw as SafetyCopy[]).filter((copy) => isLocalVaultEnvelope(copy?.envelope))
    : [];
}

/** Keeps the stored workspace; the caller holds the workspace lock. */
export async function saveSafetyCopyInLock(accountHash: string, resolution: SafetyReason): Promise<void> {
  // Makes sure the partition exists and is sealed.
  await getWorkspaceInLock(accountHash);
  const key = getWorkspaceKey(accountHash);
  const envelope = (await storageLocalGet<Record<string, unknown>>([key]))[key];
  if (!isLocalVaultEnvelope(envelope)) return;
  const copies = [{ savedAt: Date.now(), resolution, envelope }, ...(await readSafetyCopies(accountHash))];
  await storageLocalSet({ [`${SAFETY_KEY_PREFIX}${accountHash}`]: copies.slice(0, MAX_SAFETY_COPIES) });
}

/** The account with the newest safety copy, preferring `accountHash`. */
export async function findSafetyCopy(
  accountHash?: string
): Promise<{ accountHash: string; savedAt: number; resolution: SafetyReason } | null> {
  const all = await storageLocalGet<Record<string, unknown>>(null);
  const accounts = accountHash
    ? [accountHash]
    : Object.keys(all)
        .filter((key) => key.startsWith(SAFETY_KEY_PREFIX))
        .map((key) => key.slice(SAFETY_KEY_PREFIX.length));
  let found: { accountHash: string; savedAt: number; resolution: SafetyReason } | null = null;
  for (const account of accounts) {
    const [copy] = await readSafetyCopies(account);
    if (copy && (!found || copy.savedAt > found.savedAt)) {
      found = { accountHash: account, savedAt: copy.savedAt, resolution: copy.resolution };
    }
  }
  return found;
}

/** Replaces the content of `workspace` with that of an earlier state. */
function applyEarlierState(workspace: WorkspacePayload, earlier: WorkspacePayload): void {
  const now = Date.now();
  // What comes back differently counts as edited now, so other devices take it.
  const touch = <T extends { updatedAt: number }>(item: T, current: T | undefined): T =>
    current && JSON.stringify(current) === JSON.stringify(item) ? item : { ...item, updatedAt: now };
  const prompts = new Map(workspace.prompts.map((prompt) => [prompt.id, prompt]));
  workspace.projects = Object.fromEntries(
    Object.entries(earlier.projects).map(([id, item]) => [id, touch(item, workspace.projects[id])])
  );
  workspace.chats = Object.fromEntries(
    Object.entries(earlier.chats ?? {}).map(([id, item]) => [id, touch(item, workspace.chats?.[id])])
  );
  workspace.prompts = earlier.prompts.map((item) => touch(item, prompts.get(item.id)));
  workspace.tagMeta = earlier.tagMeta;
}

/**
 * Makes an earlier server version the current workspace, as a new edit with a
 * version above the local and the server one. `server` is the server's current
 * state, or null when it has none. A safety copy of the local state comes first.
 */
export function restoreEarlierVersion(
  accountHash: string,
  earlier: WorkspacePayload,
  server: WorkspacePayload | null
): Promise<WorkspacePayload> {
  return withWorkspaceLock(accountHash, async () => {
    // A browser without data for this account starts from the server's state.
    if (server && !(await hasWorkspace(accountHash))) await putWorkspace(accountHash, server);
    await saveSafetyCopyInLock(accountHash, 'restore');

    const workspace = await getWorkspaceInLock(accountHash);
    const before = JSON.parse(JSON.stringify(workspace)) as WorkspacePayload;
    // Compared with the server's items, so that other devices take every difference
    // and a removal of what another device added is recorded as well.
    const current: WorkspacePayload = {
      ...before,
      projects: { ...before.projects, ...server?.projects },
      chats: { ...before.chats, ...server?.chats },
      prompts: [...new Map([...before.prompts, ...(server?.prompts ?? [])].map((item) => [item.id, item])).values()]
    };
    const deleted = emptyDeletionRecords();
    for (const records of [server?.deleted, before.deleted]) {
      Object.assign(deleted.projects, records?.projects);
      Object.assign(deleted.chats, records?.chats);
      Object.assign(deleted.prompts, records?.prompts);
    }

    Object.assign(workspace, JSON.parse(JSON.stringify(current)) as WorkspacePayload);
    applyEarlierState(workspace, earlier);
    workspace.chats = pruneWorkspaceChats(workspace.chats);
    workspace.deleted = deleted;
    trackChanges(current, workspace);
    workspace.version = Math.max(workspace.version, server?.version ?? 0);
    await saveWorkspace(accountHash, workspace);
    await updateSyncMeta(accountHash, {
      op: 'reset',
      lastSyncedVersion: server?.version ?? 0,
      localVersion: workspace.version + 1
    });
    return getWorkspaceInLock(accountHash);
  });
}

/**
 * Brings back the workspace as it was before the last conflict decision or
 * restore. It is saved as a new edit, so the next sync uploads it. False
 * without a copy.
 */
export function undoLastConflictDecision(accountHash: string): Promise<boolean> {
  return withWorkspaceLock(accountHash, async () => {
    const [copy, ...rest] = await readSafetyCopies(accountHash);
    if (!copy) return false;
    const opened = await openWorkspaceEnvelope(accountHash, await requireRawIdentifier(accountHash), copy.envelope);
    if (!opened) return false;
    const restored = opened.payload;

    await mutateInLock(accountHash, (workspace) => applyEarlierState(workspace, restored));

    await storageLocalSet({ [`${SAFETY_KEY_PREFIX}${accountHash}`]: rest });
    return true;
  });
}

/** Builds the per-project JSON export (project metadata + chat listing). */
export async function exportWorkspaceProject(
  accountHash: string,
  projectId: string
): Promise<{ json: string; filename: string } | null> {
  const workspace = await getWorkspace(accountHash);
  const project = workspace.projects[projectId];
  if (!project) return null;

  const chats = Object.values(workspace.chats ?? {})
    .filter((chat) => chat.projectId === project.id)
    .map((chat) => ({ conversationId: chat.conversationId, title: chat.title }));
  const payload = {
    project: {
      id: project.id,
      name: project.name,
      icon: project.icon,
      color: project.color ?? null,
      isPinned: project.isPinned === true,
      createdAt: project.createdAt,
      updatedAt: project.updatedAt,
      sortIndex: project.sortIndex
    },
    chats
  };
  const filename = `${sanitizeWorkspaceFilename(project.name)}.json`;
  return { json: JSON.stringify(payload, null, 2), filename };
}

function sanitizeWorkspaceFilename(name: string): string {
  return name.replace(/[^a-zA-Z0-9-_]+/g, '_').replace(/^_+|_+$/g, '') || 'project';
}