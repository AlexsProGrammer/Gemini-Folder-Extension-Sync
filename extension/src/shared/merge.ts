/**
 * Pure merge logic of workspaces: change tracking, deletion records and the
 * three-way merge against the last synced state. No storage, no side effects
 * on the inputs (except `trackChanges`, which edits the draft it is given).
 */
import { promptFingerprint } from './promptFingerprint';
import { breakProjectParentCycles } from './schemas';
import {
  WORKSPACE_SCHEMA_VERSION,
  type ChatRef,
  type ConflictItem,
  type ConflictItemType,
  type DeletionRecords,
  type Project,
  type PromptTemplate,
  type SyncBase,
  type TagMeta,
  type WorkspacePayload
} from './types';

export const DELETION_RECORD_TTL_MS = 90 * 24 * 60 * 60 * 1000;

export type MergePreference = 'local' | 'remote';

export interface MergeResult {
  workspace: WorkspacePayload;
  /** Items both sides changed differently. Only reported when a base is given. */
  conflicts: ConflictItem[];
}

interface Item {
  updatedAt: number;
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

function canonical(value: unknown): string {
  return JSON.stringify(canonicalizeValue(value));
}

/* What counts as a change of an item: everything a user can edit. */

function projectContent(project: Project): string {
  const { updatedAt: _updatedAt, chatIds, ...rest } = project;
  return canonical({ ...rest, chatIds: [...(chatIds ?? [])].sort() });
}

function chatContent(chat: ChatRef): string {
  return canonical({
    title: chat.title,
    isPinned: chat.isPinned === true,
    projectId: chat.projectId ?? null
  });
}

function promptContent(prompt: PromptTemplate): string {
  return canonical({
    title: prompt.title,
    content: prompt.content,
    tags: prompt.tags,
    isFavorite: prompt.isFavorite === true
  });
}

export function emptyDeletionRecords(): DeletionRecords {
  return { projects: {}, chats: {}, prompts: {} };
}

function copyRecords(records: DeletionRecords | undefined): DeletionRecords {
  return {
    projects: { ...(records?.projects ?? {}) },
    chats: { ...(records?.chats ?? {}) },
    prompts: { ...(records?.prompts ?? {}) }
  };
}

function expireRecords(records: DeletionRecords, now: number): DeletionRecords {
  for (const type of Object.values(records)) {
    for (const [id, deletedAt] of Object.entries(type as Record<string, number>)) {
      if (now - deletedAt > DELETION_RECORD_TTL_MS) delete (type as Record<string, number>)[id];
    }
  }
  return records;
}

function hasRecords(records: DeletionRecords): boolean {
  return Object.values(records).some((type) => Object.keys(type).length > 0);
}

function byId(prompts: PromptTemplate[]): Record<string, PromptTemplate> {
  return Object.fromEntries(prompts.map((prompt) => [prompt.id, prompt]));
}

/* ------------------------------------------------------------------ *
 * Change tracking of local mutations
 * ------------------------------------------------------------------ */

function trackItems<T extends Item>(
  before: Record<string, T>,
  after: Record<string, T>,
  records: Record<string, number>,
  content: (item: T) => string,
  keepUntouchedTime: boolean,
  now: number
): void {
  for (const id of Object.keys(before)) {
    if (!after[id]) records[id] = now;
  }
  for (const [id, item] of Object.entries(after)) {
    const previous = before[id];
    if (!previous) {
      // Added again: the addition must be newer than the deletion elsewhere.
      if (records[id] !== undefined) item.updatedAt = Math.max(now, records[id] + 1);
    } else if (content(previous) !== content(item)) {
      if (item.updatedAt === previous.updatedAt) item.updatedAt = Math.max(now, previous.updatedAt + 1);
    } else if (keepUntouchedTime) {
      // Saved without a change: it must not look edited to the merge.
      item.updatedAt = previous.updatedAt;
    }
    delete records[id];
  }
}

/**
 * Compares a mutated workspace with its state before the mutation: records
 * deletions and sets `updatedAt` exactly on what changed.
 */
export function trackChanges(before: WorkspacePayload, draft: WorkspacePayload, now = Date.now()): void {
  const records = copyRecords(draft.deleted);
  trackItems(before.projects, draft.projects, records.projects, projectContent, true, now);
  // A chat's time also orders the chat list, so an unchanged one keeps what the caller set.
  trackItems(before.chats ?? {}, draft.chats ?? {}, records.chats, chatContent, false, now);
  trackItems(byId(before.prompts), byId(draft.prompts), records.prompts, promptContent, true, now);
  expireRecords(records, now);
  if (hasRecords(records)) draft.deleted = records;
  else delete draft.deleted;
}

/* ------------------------------------------------------------------ *
 * Merge
 * ------------------------------------------------------------------ */

/** The newer item; equal times are settled by content so both devices agree. */
function newer<T extends Item>(a: T, b: T): T {
  if (a.updatedAt !== b.updatedAt) return a.updatedAt > b.updatedAt ? a : b;
  return canonical(a) >= canonical(b) ? a : b;
}

interface MergeItemsOptions<T> {
  type: ConflictItemType;
  content: (item: T) => string;
  name: (item: T) => string;
  base?: Record<string, number>;
  localDeleted: Record<string, number>;
  remoteDeleted: Record<string, number>;
  prefer?: MergePreference;
  conflicts: ConflictItem[];
  now: number;
}

function mergeItems<T extends Item>(
  local: Record<string, T>,
  remote: Record<string, T>,
  options: MergeItemsOptions<T>
): { items: Record<string, T>; deleted: Record<string, number> } {
  const { base, content, prefer } = options;
  const items: Record<string, T> = {};
  const deleted: Record<string, number> = {};
  for (const source of [options.localDeleted, options.remoteDeleted]) {
    for (const [id, deletedAt] of Object.entries(source)) deleted[id] = Math.max(deleted[id] ?? 0, deletedAt);
  }

  for (const id of new Set([...Object.keys(local), ...Object.keys(remote)])) {
    const mine = local[id];
    const theirs = remote[id];
    const synced = base?.[id];

    if (mine && theirs) {
      let winner = newer(mine, theirs);
      if (base && content(mine) !== content(theirs)) {
        const changedHere = mine.updatedAt !== synced;
        const changedThere = theirs.updatedAt !== synced;
        if (changedHere && !changedThere) winner = mine;
        else if (changedThere && !changedHere) winner = theirs;
        else if (changedHere && changedThere) {
          options.conflicts.push({ type: options.type, id, name: options.name(winner) });
          if (prefer) winner = prefer === 'local' ? mine : theirs;
        }
      }
      items[id] = winner;
    } else {
      const only = mine ?? theirs;
      const deletedAt = (mine ? options.remoteDeleted : options.localDeleted)[id];
      // Known from the last sync: the other side removed it unless it was
      // edited here since. Otherwise the deletion record decides.
      const gone = synced !== undefined
        ? only.updatedAt === synced
        : deletedAt !== undefined && deletedAt > only.updatedAt;
      if (gone) deleted[id] ??= options.now;
      else items[id] = only;
    }
    if (items[id]) delete deleted[id];
  }
  return { items, deleted };
}

/**
 * The same prompt created on two devices has two ids. Keeps the newer one of
 * each title and content.
 */
function collapseDuplicatePrompts(prompts: PromptTemplate[]): PromptTemplate[] {
  const kept = new Map<string, PromptTemplate>();
  for (const prompt of prompts) {
    const fingerprint = promptFingerprint(prompt);
    const other = kept.get(fingerprint);
    kept.set(fingerprint, other ? newer(other, prompt) : prompt);
  }
  return Array.from(kept.values()).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
}

function mergeTagMeta(
  local: Record<string, TagMeta>,
  remote: Record<string, TagMeta>,
  base?: Record<string, string>
): Record<string, TagMeta> {
  const merged: Record<string, TagMeta> = {};
  for (const tag of new Set([...Object.keys(remote), ...Object.keys(local)])) {
    const mine = local[tag];
    const theirs = remote[tag];
    const synced = base?.[tag];
    if (mine && theirs) merged[tag] = synced !== undefined && mine.color === synced ? theirs : mine;
    // Present at the last sync and unchanged: the other side removed it.
    else if (synced === undefined || (mine ?? theirs).color !== synced) merged[tag] = mine ?? theirs;
  }
  return merged;
}

/** Removes references to items the merge dropped. */
function repair(
  projects: Record<string, Project>,
  chats: Record<string, ChatRef>,
  deleted: DeletionRecords,
  now: number
): void {
  for (const [id, project] of Object.entries(projects)) {
    let next = project;
    if (project.parentId && !projects[project.parentId]) {
      next = { ...next, parentId: null, updatedAt: next.updatedAt + 1 };
    }
    if (next.chatIds?.some((chatId) => deleted.chats[chatId] !== undefined && !chats[chatId])) {
      next = { ...next, chatIds: next.chatIds.filter((chatId) => deleted.chats[chatId] === undefined || chats[chatId]) };
    }
    projects[id] = next;
  }
  breakProjectParentCycles(projects);

  for (const [id, chat] of Object.entries(chats)) {
    if (!chat.projectId || projects[chat.projectId]) continue;
    if (chat.isPinned === true) {
      chats[id] = { ...chat, projectId: null, updatedAt: chat.updatedAt + 1 };
    } else {
      delete chats[id];
      deleted.chats[id] = now;
    }
  }
}

/**
 * Merges two workspaces. With a base (the last synced state) each side's
 * changes are recognized without comparing the clocks of two devices; without
 * one, the newer item and the deletion records decide.
 */
export function mergeWorkspaces(
  local: WorkspacePayload,
  remote: WorkspacePayload,
  accountId: string,
  base?: SyncBase | null,
  prefer?: MergePreference
): MergeResult {
  const now = Date.now();
  const conflicts: ConflictItem[] = [];
  const localDeleted = copyRecords(local.deleted);
  const remoteDeleted = copyRecords(remote.deleted);
  const shared = { prefer, conflicts, now };

  const projects = mergeItems(local.projects, remote.projects, {
    ...shared,
    type: 'project',
    content: projectContent,
    name: (project) => project.name,
    base: base?.projects,
    localDeleted: localDeleted.projects,
    remoteDeleted: remoteDeleted.projects
  });
  // Chat ids attached to a project are collected from both sides.
  for (const [id, project] of Object.entries(projects.items)) {
    const chatIds = [...new Set([...(local.projects[id]?.chatIds ?? []), ...(remote.projects[id]?.chatIds ?? [])])];
    if (chatIds.length > 0) projects.items[id] = { ...project, chatIds: chatIds.sort() };
  }

  const chats = mergeItems(local.chats ?? {}, remote.chats ?? {}, {
    ...shared,
    type: 'chat',
    content: chatContent,
    name: (chat) => chat.title || 'Untitled chat',
    base: base?.chats,
    localDeleted: localDeleted.chats,
    remoteDeleted: remoteDeleted.chats
  });

  const prompts = mergeItems(byId(local.prompts), byId(remote.prompts), {
    ...shared,
    type: 'prompt',
    content: promptContent,
    name: (prompt) => prompt.title,
    base: base?.prompts,
    localDeleted: localDeleted.prompts,
    remoteDeleted: remoteDeleted.prompts
  });

  const deleted: DeletionRecords = {
    projects: projects.deleted,
    chats: chats.deleted,
    prompts: prompts.deleted
  };
  repair(projects.items, chats.items, deleted, now);
  expireRecords(deleted, now);

  return {
    conflicts,
    workspace: {
      schemaVersion: WORKSPACE_SCHEMA_VERSION,
      accountId,
      version: Math.max(local.version, remote.version) + 1,
      updatedAt: now,
      projects: projects.items,
      prompts: collapseDuplicatePrompts(Object.values(prompts.items)),
      tagMeta: mergeTagMeta(local.tagMeta ?? {}, remote.tagMeta ?? {}, base?.tags),
      chats: chats.items,
      // Sidebar preferences are device-local; the local view wins on merge.
      uiPrefs: local.uiPrefs ?? remote.uiPrefs,
      ...(hasRecords(deleted) ? { deleted } : {})
    }
  };
}

/** True when both hold the same items and deletions, whatever their revision. */
export function hasSameContent(a: WorkspacePayload, b: WorkspacePayload): boolean {
  const content = (w: WorkspacePayload) =>
    canonical({
      projects: w.projects,
      chats: w.chats ?? {},
      prompts: byId(w.prompts),
      tagMeta: w.tagMeta ?? {},
      deleted: w.deleted ?? emptyDeletionRecords()
    });
  return content(a) === content(b);
}

/** The ids and times of a synced workspace, kept to recognize later changes. */
export function toSyncBase(workspace: WorkspacePayload): SyncBase {
  const times = (items: Record<string, Item>) =>
    Object.fromEntries(Object.entries(items).map(([id, item]) => [id, item.updatedAt]));
  return {
    projects: times(workspace.projects),
    chats: times(workspace.chats ?? {}),
    prompts: times(byId(workspace.prompts)),
    tags: Object.fromEntries(Object.entries(workspace.tagMeta ?? {}).map(([tag, meta]) => [tag, meta.color]))
  };
}
