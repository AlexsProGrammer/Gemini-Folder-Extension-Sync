import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/shared/account', async (original) => ({
  ...(await original<typeof import('../src/shared/account')>()),
  getRawIdentifierForHash: async () => 'someone@example.com'
}));

import { deriveWorkspaceKey, encryptWorkspace, isCurrentFormat, SyncKey } from '../src/shared/crypto';
import { changePassphrase } from '../src/shared/passphraseChange';
import { SyncEngine } from '../src/shared/syncEngine';
import { trackChanges } from '../src/shared/merge';
import {
  addFolder,
  getSyncMeta,
  getWorkspace,
  markSyncDirty,
  saveSyncSettings,
  saveWorkspace,
  undoLastConflictDecision,
  updateProjectMetadata
} from '../src/shared/storage';
import { hasServerPermission, toPermissionPattern } from '../src/shared/serverOrigin';
import type { EncryptedSyncEnvelope, SyncConflictDetail, SyncSettings, WorkspacePayload } from '../src/shared/types';

const SERVER = 'https://sync.example';

/** Stands in for the server, with the conflict rules of `sync.service.ts`. */
const rows = new Map<string, EncryptedSyncEnvelope>();
let posts = 0;
let beforePost: (() => Promise<void>) | null = null;

async function fakeFetch(url: string, init: RequestInit): Promise<Response> {
  const id = url.split('/').pop()!;
  const row = rows.get(id);
  const etag = (blob: EncryptedSyncEnvelope) => `"v${blob.version}-${blob.updatedAt}"`;
  if (init.method === 'GET') {
    if (!row) return new Response(null, { status: 404 });
    if ((init.headers as Record<string, string>)['If-None-Match'] === etag(row)) {
      return new Response(null, { status: 304, headers: { ETag: etag(row) } });
    }
    return Response.json({ ...row, accountId: id }, { headers: { ETag: etag(row) } });
  }
  posts += 1;
  await beforePost?.();
  const dto = JSON.parse(String(init.body)) as EncryptedSyncEnvelope;
  const existing = rows.get(id);
  if (existing && (existing.version !== dto.baseVersion || dto.version <= existing.version)) {
    return Response.json({ serverState: { ...existing, accountId: id } }, { status: 409 });
  }
  rows.set(id, dto);
  return Response.json(
    { status: 'success', version: dto.version, updatedAt: dto.updatedAt },
    { headers: { ETag: etag(dto) } }
  );
}

let toBackground: (message: unknown) => Promise<unknown>;
const toNobody = async () => undefined;

beforeAll(async () => {
  let listener!: (message: unknown, sender: unknown, respond: (value: unknown) => void) => void;
  chrome.runtime.onMessage.addListener = (fn: typeof listener) => { listener = fn; };
  Object.assign(chrome, { permissions: { contains: async () => true, request: async () => true } });
  await import('../src/background');
  toBackground = (message) =>
    new Promise((resolve) => listener(message, { id: 'test-extension', url: 'https://gemini.google.com/app' }, resolve));
});

const settings = (serverUrl: string): SyncSettings => ({
  serverUrl,
  apiKey: 'k',
  useGlobalPassphrase: true,
  globalPassphrase: 'secret',
  accountPassphrases: {}
});

let account = '';
let accounts = 0;
let engine: SyncEngine;

beforeEach(async () => {
  Object.assign(chrome.runtime, { sendMessage: toBackground });
  vi.stubGlobal('fetch', fakeFetch);
  await chrome.storage.local.remove(Object.keys(await chrome.storage.local.get(null)));
  rows.clear();
  posts = 0;
  beforePost = null;
  account = (accounts += 1).toString(16).padStart(64, '0');
  await saveSyncSettings(settings(SERVER));
  engine = new SyncEngine();
  await engine.setPassphrase(account, 'secret');
});
afterEach(() => vi.unstubAllGlobals());

async function edit(title: string): Promise<void> {
  const workspace = await getWorkspace(account);
  await saveWorkspace(account, {
    ...workspace,
    prompts: [{ id: title, title, content: title, createdAt: 1, updatedAt: 1 }]
  } as never);
}

/** What the "Sync now" button does. */
async function syncNow(): Promise<void> {
  await engine.pull(account, { force: true });
  const status = engine.getSyncStatus(account);
  if (status !== 'error' && status !== 'conflict' && (await getSyncMeta(account)).dirty) {
    await engine.pushNow(account);
  }
}

async function synced(): Promise<void> {
  await edit('first');
  await syncNow();
  await edit('second');
  await syncNow();
  expect(engine.getSyncStatus(account)).toBe('synced');
  posts = 0;
}

describe('server data deleted', () => {
  it('uploads again exactly once, then reports in sync', async () => {
    await synced();
    rows.clear();

    await syncNow();

    expect(posts).toBe(1);
    expect(rows.has(account)).toBe(true);
    expect(engine.getSyncStatus(account)).toBe('synced');
  });

  it('raises a conflict when another device uploaded first', async () => {
    await edit('from the other device');
    await syncNow();
    const other = rows.get(account)!;
    await synced();
    rows.clear();
    // The other device's upload lands between our 404 and our upload.
    beforePost = async () => { rows.set(account, other); };

    await syncNow();

    expect(engine.getSyncStatus(account)).toBe('conflict');
    expect(rows.get(account)).toEqual(other);
  });

  it('does not report in sync from local metadata alone', async () => {
    await synced();
    rows.clear();
    const fresh = new SyncEngine();
    await fresh.setPassphrase(account, 'secret');

    await fresh.pushNow(account);
    expect(fresh.getSyncStatus(account)).not.toBe('synced');
    await fresh.pushNow(account);

    expect(rows.has(account)).toBe(true);
  });
});

describe('server holds older data', () => {
  it('overwrites a restored server that is behind what was synced', async () => {
    await edit('old');
    await syncNow();
    const backup = rows.get(account)!;
    await edit('new');
    await syncNow();
    rows.set(account, backup);

    await syncNow();

    expect(rows.get(account)!.version).toBe((await getWorkspace(account)).version);
    expect(engine.getSyncStatus(account)).toBe('synced');
  });

  it('marks a clean workspace dirty when local is newer than the synced server version', async () => {
    await synced();
    const server = rows.get(account)!;
    const workspace = await getWorkspace(account);
    await edit('third');
    await chrome.storage.local.set({
      [`sync_meta_${account}`]: { lastSyncedVersion: server.version, dirty: false }
    });

    await syncNow();

    expect(rows.get(account)!.version).toBeGreaterThan(workspace.version);
    expect(engine.getSyncStatus(account)).toBe('synced');
  });

  it('keeps a remote edit that is ahead of what was synced', async () => {
    await synced();
    const server = rows.get(account)!;
    const workspace = await getWorkspace(account);
    const changed = (content: string) => workspace.prompts.map((prompt) => ({ ...prompt, content, updatedAt: Date.now() }));
    const key = await SyncKey.create('secret', account);
    const theirs = { ...workspace, version: server.version + 1, prompts: changed('theirs') };
    const remote = { ...server, ...(await key.encrypt(theirs)), version: theirs.version, updatedAt: theirs.updatedAt };
    rows.set(account, remote);
    await saveWorkspace(account, { ...workspace, prompts: changed('mine') });

    await syncNow();
    await engine.pushNow(account);

    expect(engine.getSyncStatus(account)).toBe('conflict');
    expect(rows.get(account)).toEqual(remote);
  });
});

describe('server address', () => {
  it('uploads everything to a new server', async () => {
    await synced();
    rows.clear();

    await saveSyncSettings(settings('https://other.example'));

    expect(await getSyncMeta(account)).toMatchObject({ lastSyncedVersion: 0, dirty: true });
    expect((await getSyncMeta(account)).etag).toBeUndefined();
    await syncNow();
    expect(rows.has(account)).toBe(true);
  });

  it('raises no conflict when the new address has the same data', async () => {
    await synced();
    await saveSyncSettings(settings('http://192.168.0.2:3350'));

    await syncNow();

    expect(engine.getSyncStatus(account)).toBe('synced');
  });

  it('keeps the metadata when only a trailing slash changed', async () => {
    await synced();
    const before = await getSyncMeta(account);

    await saveSyncSettings(settings(`${SERVER}/`));

    expect(await getSyncMeta(account)).toEqual(before);
  });
});

describe('sync_meta writer', () => {
  it('keeps an edit made during a push dirty and uploads it next', async () => {
    await edit('first');
    beforePost = async () => {
      beforePost = null;
      await edit('during');
    };

    await engine.pushNow(account);
    expect((await getSyncMeta(account)).dirty).toBe(true);
    await engine.pushNow(account);

    expect(posts).toBe(2);
    expect((await getSyncMeta(account)).dirty).toBe(false);
  });

  it('still saves dirty when the background script does not answer', async () => {
    Object.assign(chrome.runtime, { sendMessage: toNobody });

    await markSyncDirty(account, 4);

    expect(await getSyncMeta(account)).toEqual({ lastSyncedVersion: 0, dirty: true, localVersion: 4 });
  });
});

describe('host permission', () => {
  it.each([
    ['https://sync.example:8443', 'https://sync.example/*'],
    ['https://sync.example', 'https://sync.example/*'],
    ['http://192.168.0.2:3350', 'http://192.168.0.2/*'],
    ['https://sync.example/base/path', 'https://sync.example/*'],
    ['not a url', null],
    ['ftp://sync.example', null]
  ])('turns %s into %s', (url, pattern) => {
    expect(toPermissionPattern(url)).toBe(pattern);
  });

  it('accepts an older grant that includes the port', async () => {
    const contains = async ([origin]: string[]) => origin === 'http://nas:3350/*';
    expect(await hasServerPermission(contains, 'http://nas:3350')).toBe(true);
  });

  it('treats a rejected port pattern as not granted', async () => {
    const contains = async ([origin]: string[]) => {
      if (origin.includes(':3350')) throw new Error('Invalid match pattern');
      return false;
    };
    expect(await hasServerPermission(contains, 'http://nas:3350')).toBe(false);
  });

  it('reports a rejected pattern as its own error', async () => {
    Object.assign(chrome, {
      permissions: {
        contains: async () => { throw new Error('Invalid match pattern'); },
        request: async () => false
      }
    });
    const response = await toBackground({
      action: 'SYNC_PULL', accountId: account, serverUrl: SERVER, apiKey: 'k'
    });
    Object.assign(chrome, { permissions: { contains: async () => true, request: async () => true } });

    expect(response).toMatchObject({ success: false, error: 'permission_pattern_rejected' });
  });
});

/** A second device: changes what the server holds and uploads it. */
async function otherDevice(change: (workspace: WorkspacePayload) => void): Promise<void> {
  const key = await SyncKey.create('secret', account);
  const row = rows.get(account)!;
  const workspace = await key.decrypt(row.ciphertext, row.iv);
  const before = structuredClone(workspace);
  change(workspace);
  trackChanges(before, workspace);
  workspace.version += 1;
  workspace.updatedAt = Date.now();
  rows.set(account, {
    ...(await key.encrypt(workspace)),
    version: workspace.version,
    updatedAt: workspace.updatedAt,
    baseVersion: row.version
  });
}

async function serverWorkspace(): Promise<WorkspacePayload> {
  const row = rows.get(account)!;
  return (await SyncKey.create('secret', account)).decrypt(row.ciphertext, row.iv);
}

const names = (workspace: WorkspacePayload) =>
  Object.values(workspace.projects).map((project) => project.name).sort();

describe('two devices', () => {
  let a = '';
  let b = '';

  beforeEach(async () => {
    a = (await addFolder(account, null, 'A')).id;
    b = (await addFolder(account, null, 'B')).id;
    await syncNow();
    expect(engine.getSyncStatus(account)).toBe('synced');
  });

  async function settle(): Promise<void> {
    await syncNow();
    await vi.waitFor(async () => {
      expect((await getSyncMeta(account)).dirty).toBe(false);
      expect(engine.getSyncStatus(account)).toBe('synced');
    }, { timeout: 3000 });
  }

  it('merges changes to different projects without a dialog', async () => {
    await otherDevice((workspace) => { workspace.projects[b].name = 'B remote'; });
    await updateProjectMetadata(account, a, { name: 'A local' });

    await settle();

    expect(names(await getWorkspace(account))).toEqual(['A local', 'B remote']);
    expect(names(await serverWorkspace())).toEqual(['A local', 'B remote']);
  });

  it('keeps a project deleted on the other device deleted', async () => {
    await otherDevice((workspace) => { delete workspace.projects[b]; });
    await updateProjectMetadata(account, a, { name: 'A local' });

    await settle();

    expect(names(await getWorkspace(account))).toEqual(['A local']);
    expect(names(await serverWorkspace())).toEqual(['A local']);
  });

  async function raiseConflict(): Promise<SyncConflictDetail> {
    await otherDevice((workspace) => {
      workspace.projects[a].name = 'A remote';
      workspace.projects[b].name = 'B remote';
    });
    await updateProjectMetadata(account, a, { name: 'A local' });
    await syncNow();
    expect(engine.getSyncStatus(account)).toBe('conflict');
    return engine.getUnresolvedConflict(account)!;
  }

  it('asks only about the item both changed', async () => {
    const conflict = await raiseConflict();
    expect(conflict.items).toEqual([{ type: 'project', id: a, name: expect.any(String) }]);
  });

  for (const [resolution, expected] of [['keep_local', 'A local'], ['keep_remote', 'A remote']] as const) {
    it(`${resolution} decides that item, keeps later edits and can be undone`, async () => {
      const conflict = await raiseConflict();
      const c = (await addFolder(account, null, 'typed while the dialog was open')).id;

      await engine.resolveConflictResolution(resolution, conflict, account);

      const merged = await serverWorkspace();
      expect(merged.projects[a].name).toBe(expected);
      expect(merged.projects[b].name).toBe('B remote');
      expect(merged.projects[c]).toBeDefined();

      expect(await undoLastConflictDecision(account)).toBe(true);
      const restored = await getWorkspace(account);
      expect(restored.projects[a].name).toBe('A local');
      expect(restored.projects[b].name).toBe('B');
    });
  }

  for (const resolution of ['keep_local', 'merge'] as const) {
    it(`${resolution} on the first sync keeps an edit made while the dialog was open`, async () => {
      await chrome.storage.local.remove(`sync_base_${account}`);
      const conflict = await raiseConflict();
      expect(conflict.items).toBeUndefined();
      await updateProjectMetadata(account, b, { notes: 'typed while the dialog was open' });

      await engine.resolveConflictResolution(resolution, conflict, account);

      expect((await serverWorkspace()).projects[b].notes).toBe('typed while the dialog was open');
    });
  }
});

describe('encryption format and passphrase', () => {
  const config = { serverUrl: SERVER, apiKey: 'k' };
  const NEXT = 'next-passphrase';
  const opens = async (passphrase: string, id: string) => {
    const row = rows.get(id)!;
    return (await SyncKey.create(passphrase, id)).verifies(row.ciphertext, row.iv);
  };

  it('converts old server data without an edit, once', async () => {
    await synced();
    const workspace = await getWorkspace(account);
    const server = rows.get(account)!;
    rows.set(account, {
      ...server,
      ...(await encryptWorkspace(workspace, await deriveWorkspaceKey('secret', account)))
    });
    // What an updated extension finds: no key settings yet.
    await chrome.storage.local.remove(`sync_kdf_${account}`);

    await syncNow();
    await engine.pushNow(account);

    expect(posts).toBe(1);
    expect(isCurrentFormat(rows.get(account)!.ciphertext)).toBe(true);
    expect(engine.getSyncStatus(account)).toBe('synced');
    await syncNow();
    expect(posts).toBe(1);
  });

  it('changes the passphrase without touching the sync metadata', async () => {
    await synced();
    const meta = await getSyncMeta(account);

    expect(await changePassphrase(config, [account], account, 'secret', NEXT)).toBe(1);

    expect(await opens(NEXT, account)).toBe(true);
    expect(await opens('secret', account)).toBe(false);
    expect(await getSyncMeta(account)).toEqual(meta);

    // A tab that still holds the old passphrase reports it.
    await engine.pull(account, { force: true });
    expect(engine.getSyncStatus(account)).toBe('error');
    const next = new SyncEngine();
    await next.setPassphrase(account, NEXT);
    await next.pull(account, { force: true });
    expect(next.getSyncStatus(account)).toBe('synced');
  });

  it('rejects a wrong current passphrase', async () => {
    await synced();
    const server = rows.get(account);

    await expect(changePassphrase(config, [account], account, 'wrong', NEXT)).rejects.toThrow('current passphrase');

    expect(rows.get(account)).toBe(server);
  });

  it('keeps the old passphrase everywhere when an upload fails', async () => {
    await synced();
    const other = 'f'.repeat(64);
    rows.set(other, { ...rows.get(account)!, ...(await (await SyncKey.create('secret', other)).encrypt(await getWorkspace(account))) });
    // The second upload fails.
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) =>
      init.method === 'POST' && url.endsWith(other) ? new Response(null, { status: 500 }) : fakeFetch(url, init)
    );

    await expect(changePassphrase(config, [account, other], account, 'secret', NEXT)).rejects.toThrow();

    expect(await opens('secret', account)).toBe(true);
    expect(await opens('secret', other)).toBe(true);
  }, 20_000);
});
