import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/shared/account', async (original) => ({
  ...(await original<typeof import('../src/shared/account')>()),
  getRawIdentifierForHash: async () => 'someone@example.com'
}));

import { createWorkspaceDrawer } from '../src/content/ui/workspaceDrawer';
import { importData } from '../src/shared/backup';
import { mergeWorkspaces, toSyncBase, trackChanges } from '../src/shared/merge';
import {
  addFolder,
  createEmptyWorkspace,
  deleteWorkspaceProject,
  getWorkspace,
  mutateWorkspacePrompts,
  saveWorkspace,
  setWorkspaceChatPinned,
  updateProjectMetadata,
  upsertWorkspaceChatRefs
} from '../src/shared/storage';
import { enableWipeGuard } from '../src/shared/webext';
import type { Project, PromptTemplate, WorkspacePayload } from '../src/shared/types';

const HOUR = 60 * 60 * 1000;
let account = '';
let accounts = 100;

beforeEach(async () => {
  await chrome.storage.local.remove(Object.keys(await chrome.storage.local.get(null)));
  account = (accounts += 1).toString(16).padStart(64, '0');
});
afterEach(() => enableWipeGuard(null));

const project = (id: string, name = id, updatedAt = 1000): Project => ({
  id, name, kind: 'project', parentId: null, icon: 'default', chatIds: [],
  createdAt: 1, updatedAt, sortIndex: 0, order: 0
});
const chat = (id: string, title = id, updatedAt = 1000) => ({
  conversationId: id, title, projectId: 'p', isPinned: true, updatedAt
});
const prompt = (id: string, content = id, updatedAt = 1000): PromptTemplate => ({
  id, title: id, content, tags: [], createdAt: 1, updatedAt
});

function workspace(change: (draft: WorkspacePayload) => void = () => undefined): WorkspacePayload {
  const draft = { ...createEmptyWorkspace(account), chats: {} } as WorkspacePayload;
  draft.projects.p = project('p');
  change(draft);
  return draft;
}

/** One entry per item type, so every rule is checked for all three. */
const KINDS = [
  {
    kind: 'project',
    seed: (w: WorkspacePayload) => { w.projects.x = project('x'); },
    edit: (w: WorkspacePayload, value: string, at: number) => { w.projects.x = project('x', value, at); },
    read: (w: WorkspacePayload) => w.projects.x?.name,
    remove: (w: WorkspacePayload) => { delete w.projects.x; }
  },
  {
    kind: 'chat',
    seed: (w: WorkspacePayload) => { w.chats!.x = chat('x'); },
    edit: (w: WorkspacePayload, value: string, at: number) => { w.chats!.x = chat('x', value, at); },
    read: (w: WorkspacePayload) => w.chats?.x?.title,
    remove: (w: WorkspacePayload) => { delete w.chats!.x; }
  },
  {
    kind: 'prompt',
    seed: (w: WorkspacePayload) => { w.prompts = [prompt('x')]; },
    edit: (w: WorkspacePayload, value: string, at: number) => { w.prompts = [prompt('x', value, at)]; },
    read: (w: WorkspacePayload) => w.prompts.find((item) => item.id === 'x')?.content,
    remove: (w: WorkspacePayload) => { w.prompts = []; }
  }
] as const;

describe.each(KINDS)('merging a $kind', ({ seed, edit, read, remove }) => {
  const shared = () => workspace(seed);
  const merge = (local: WorkspacePayload, remote: WorkspacePayload, base = toSyncBase(shared())) =>
    mergeWorkspaces(local, remote, account, base);
  const edited = (value: string, at = 2000) => workspace((w) => edit(w, value, at));
  const removed = (at: number) => {
    const draft = shared();
    remove(draft);
    trackChanges(shared(), draft, at);
    return draft;
  };

  it('takes the only side that changed, whatever its clock says', () => {
    for (const at of [2000, 500]) {
      expect(read(merge(edited('mine', at), shared()).workspace)).toBe('mine');
      expect(read(merge(shared(), edited('theirs', at)).workspace)).toBe('theirs');
    }
  });

  it('reports a conflict only when both changed it differently', () => {
    expect(merge(shared(), shared()).conflicts).toEqual([]);
    expect(merge(edited('same'), edited('same', 3000)).conflicts).toEqual([]);
    expect(merge(edited('mine'), edited('theirs', 3000)).conflicts).toHaveLength(1);
  });

  it('gives the same content in both directions', () => {
    const a = edited('mine', 2000 + HOUR);
    const b = edited('theirs', 2000);
    expect(read(merge(a, b).workspace)).toBe(read(merge(b, a).workspace));
  });

  it('keeps a deletion, but not over a later edit', () => {
    const now = Date.now();
    for (const base of [toSyncBase(shared()), null]) {
      const gone = mergeWorkspaces(removed(now), shared(), account, base);
      expect(read(gone.workspace)).toBeUndefined();
      const kept = mergeWorkspaces(removed(now), edited('later', now + HOUR), account, base);
      expect(read(kept.workspace)).toBe('later');
    }
  });

  it('merges a workspace of an older version without deletion records', () => {
    const old = shared();
    delete old.deleted;
    expect(read(mergeWorkspaces(old, old, account).workspace)).toBeDefined();
  });
});

describe('repair after merging', () => {
  it('detaches chats and subfolders of a deleted project', () => {
    const start = workspace();
    const here = structuredClone(start);
    delete here.projects.p;
    trackChanges(start, here);
    const there = workspace((w) => {
      w.projects.child = { ...project('child'), parentId: 'p' };
      w.chats!.pinned = chat('pinned');
      w.chats!.plain = { ...chat('plain'), isPinned: false };
    });

    const merged = mergeWorkspaces(here, there, account, toSyncBase(start)).workspace;

    expect(merged.projects.child.parentId).toBeNull();
    expect(merged.chats!.pinned.projectId).toBeNull();
    expect(merged.chats!.plain).toBeUndefined();
  });
});

describe('stored changes', () => {
  it('records deletions and dates the chats moved out of a deleted project', async () => {
    const folder = await addFolder(account, null, 'F');
    await upsertWorkspaceChatRefs(account, [
      { conversationId: 'c1', title: 'one', projectId: folder.id, isPinned: true, updatedAt: 5 },
      { conversationId: 'c2', title: 'two', projectId: folder.id, updatedAt: 5 }
    ]);

    await deleteWorkspaceProject(account, folder.id);

    const stored = await getWorkspace(account);
    expect(Object.keys(stored.deleted!.projects)).toEqual([folder.id]);
    expect(Object.keys(stored.deleted!.chats)).toEqual(['c2']);
    expect(stored.chats!.c1.updatedAt).toBeGreaterThan(5);

    await setWorkspaceChatPinned(account, 'c2', true);
    expect((await getWorkspace(account)).deleted!.chats.c2).toBeUndefined();
  });

  it('does not date a project that was saved unchanged', async () => {
    const folder = await addFolder(account, null, 'F');
    await updateProjectMetadata(account, folder.id, { name: 'F' });
    expect((await getWorkspace(account)).projects[folder.id].updatedAt).toBe(folder.updatedAt);
  });

  it('keeps both edits when two tabs change different prompts', async () => {
    await mutateWorkspacePrompts(account, (library) => { library.prompts = [prompt('one'), prompt('two')]; });
    const change = (id: string) =>
      mutateWorkspacePrompts(account, (library) => {
        library.prompts.find((item) => item.id === id)!.content = `${id} changed`;
      });

    await Promise.all([change('one'), change('two')]);

    expect((await getWorkspace(account)).prompts.map((item) => item.content)).toEqual(['one changed', 'two changed']);
  });

  it('encrypts an import into an empty browser and marks it for upload', async () => {
    const backup = { version: 3, exportedAt: '', accounts: { [account]: workspace() } };
    const result = await importData(new File([JSON.stringify(backup)], 'backup.json'));

    expect(result.success).toBe(true);
    const stored = (await chrome.storage.local.get(`workspace_${account}`))[`workspace_${account}`];
    expect(stored).toHaveProperty('ciphertext');
    expect((await chrome.storage.local.get(`sync_meta_${account}`))[`sync_meta_${account}`]).toMatchObject({ dirty: true });
  });

  it('writes nothing from a tab loaded before all data was deleted', async () => {
    enableWipeGuard(Date.now() - 1000);
    await chrome.storage.local.set({ gp_wiped_at: Date.now() });

    await saveWorkspace(account, workspace());

    expect(Object.keys(await chrome.storage.local.get(null))).toEqual(['gp_wiped_at']);
  });
});

describe('workspace drawer', () => {
  function mount() {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const layer = document.createElement('div');
    host.attachShadow({ mode: 'open' }).appendChild(layer);
    const save = vi.fn(async () => undefined);
    const drawer = createWorkspaceDrawer({
      layer,
      loadProjectMeta: async () => ({ systemPrompt: '', notes: '' }),
      saveProjectMeta: save,
      getAccountKey: () => 'account'
    });
    const type = (text: string) => {
      const input = layer.querySelector<HTMLTextAreaElement>('[data-gp-notes-input]')!;
      input.value = text;
      input.dispatchEvent(new Event('input'));
    };
    return { drawer, save, type };
  }

  it('saves what was typed when the panel is destroyed', async () => {
    const { drawer, save, type } = mount();
    await drawer.open(project('one'));
    type('draft');

    drawer.destroy();

    expect(save).toHaveBeenCalledWith('one', { systemPrompt: '', notes: 'draft' }, 'account');
  });

  it('saves to the project the text was typed in when another one is opened', async () => {
    const { drawer, save, type } = mount();
    await drawer.open(project('one'));
    type('draft');

    await drawer.open(project('two'));
    drawer.destroy();

    expect(save.mock.calls).toEqual([['one', { systemPrompt: '', notes: 'draft' }, 'account']]);
  });
});
