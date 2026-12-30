import { readFileSync } from 'node:fs';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/shared/account', async (original) => ({
  ...(await original<typeof import('../src/shared/account')>()),
  getRawIdentifierForHash: async () => 'someone@example.com'
}));

import { listVersions, openVersion, restoreVersion, WrongPassphraseError } from '../src/shared/restore';
import {
  addFolder,
  deleteWorkspaceProject,
  findSafetyCopy,
  getSyncMeta,
  getWorkspace,
  mutateWorkspacePrompts,
  saveSyncSettings,
  undoLastConflictDecision
} from '../src/shared/storage';
import { SyncEngine } from '../src/shared/syncEngine';
import type { RemoteSyncBlob, WorkspacePayload } from '../src/shared/types';

const ACCOUNT = 'b'.repeat(64);
const PASSPHRASE = 'a long enough passphrase';
const CONFIG = { serverUrl: 'https://sync.example.com', apiKey: 'k' };

type Listener = (message: unknown, sender: unknown, respond: (value: unknown) => void) => boolean;
let listener: Listener;
const gemini = { id: 'test-extension', url: 'https://gemini.google.com/app', tab: { id: 1 } };
const ownPage = { id: 'test-extension', url: 'chrome-extension://test-extension/settings.html' };
const send = (message: unknown, sender: unknown = ownPage): Promise<any> =>
  new Promise((resolve) => listener(message, sender, resolve));

/** The push and history rules of the backend. */
const server = {
  row: null as RemoteSyncBlob | null,
  history: [] as Array<RemoteSyncBlob & { id: number; replacedAt: number }>,
  async fetch(url: string, init: RequestInit): Promise<Response> {
    const json = (body: unknown, status = 200, headers?: Record<string, string>) =>
      new Response(JSON.stringify(body), { status, headers });
    const path = new URL(url).pathname.split('/history')[1];
    if (path === '') {
      return json(
        [...server.history].reverse().map(({ id, version, updatedAt, replacedAt, ciphertext, iv }) => ({
          id, version, updatedAt, replacedAt, size: ciphertext.length + iv.length
        }))
      );
    }
    if (path) {
      const found = server.history.find((entry) => entry.id === Number(path.slice(1)));
      return found ? json(found) : json({}, 404);
    }
    const etag = (row: RemoteSyncBlob) => `"v${row.version}-${row.updatedAt}"`;
    if (init.method !== 'POST') {
      if (!server.row) return json({}, 404);
      const match = (init.headers as Record<string, string>)['If-None-Match'] === etag(server.row);
      return match
        ? new Response(null, { status: 304, headers: { ETag: etag(server.row) } })
        : json(server.row, 200, { ETag: etag(server.row) });
    }
    const body = JSON.parse(String(init.body));
    const { baseVersion, ...data } = body;
    if (server.row) {
      if (baseVersion !== server.row.version || data.version <= server.row.version) {
        return json({ serverState: server.row }, 409);
      }
      server.history.push({ ...server.row, id: server.history.length + 1, replacedAt: Date.now() });
    }
    server.row = { accountId: ACCOUNT, ...data };
    return json({ status: 'success', version: data.version, updatedAt: data.updatedAt }, 201, { ETag: etag(server.row!) });
  }
};

/** Each device has its own storage and engine. */
const devices = new Map<string, Record<string, unknown>>();
const engines = new Map<string, SyncEngine>();
let active = 'a';

async function use(name: string): Promise<SyncEngine> {
  devices.set(active, await chrome.storage.local.get(null));
  await send({ action: 'SYNC_SESSION_CLEAR' });
  await chrome.storage.local.remove(Object.keys(await chrome.storage.local.get(null)));
  await chrome.storage.local.set(devices.get(name) ?? {});
  active = name;
  await saveSyncSettings({ ...CONFIG, useGlobalPassphrase: true, globalPassphrase: PASSPHRASE, accountPassphrases: {} });
  let engine = engines.get(name);
  if (!engine) {
    engines.set(name, (engine = new SyncEngine()));
    await engine.setPassphrase(ACCOUNT, PASSPHRASE);
  }
  return engine;
}

const names = (workspace: WorkspacePayload) => Object.values(workspace.projects).map((item) => item.name).sort();
const promptIds = (workspace: WorkspacePayload) => workspace.prompts.map((item) => item.id).sort();
const addPrompt = (id: string) =>
  mutateWorkspacePrompts(ACCOUNT, (library) => {
    library.prompts.push({ id, title: id, content: id, tags: [], createdAt: 1, updatedAt: 1 });
  });

beforeAll(async () => {
  chrome.runtime.onMessage.addListener = (fn: any) => { listener = fn; };
  Object.assign(chrome, {
    permissions: { contains: async () => true, request: async () => true },
    tabs: { query: async () => [], sendMessage: async () => undefined }
  });
  await import('../src/background');
});

beforeEach(async () => {
  vi.stubGlobal('fetch', server.fetch);
  Object.assign(chrome.runtime, { sendMessage: (message: unknown) => send(message) });
  await chrome.storage.local.remove(Object.keys(await chrome.storage.local.get(null)));
  server.row = null;
  server.history = [];
  devices.clear();
  // A push an earlier test left scheduled must not reach this server.
  engines.forEach((engine) => engine.stop());
  engines.clear();
  active = 'a';
});

/** Both devices hold "Keep"; then device A deletes it and adds a prompt. */
async function wrongDeletion(): Promise<void> {
  const a = await use('a');
  const folder = await addFolder(ACCOUNT, null, 'Keep');
  await a.pushNow(ACCOUNT);
  await (await use('b')).pull(ACCOUNT);
  await use('a');
  await deleteWorkspaceProject(ACCOUNT, folder.id);
  await addPrompt('later');
  await a.pushNow(ACCOUNT);
  await (await use('b')).pull(ACCOUNT);
  expect(names(await getWorkspace(ACCOUNT))).toEqual([]);
  await use('a');
}

/** The version from before the deletion. */
async function earlier(): Promise<WorkspacePayload> {
  for (const entry of await listVersions(CONFIG, ACCOUNT)) {
    const version = await openVersion(CONFIG, ACCOUNT, entry.id, PASSPHRASE);
    if (names(version).includes('Keep')) return version;
  }
  throw new Error('No earlier version');
}

describe('restoring an earlier version', () => {
  it('reaches a second device', async () => {
    await wrongDeletion();
    const before = server.row!.version;

    expect(await restoreVersion(CONFIG, ACCOUNT, await earlier(), PASSPHRASE)).toEqual({ uploaded: true });
    expect(server.row!.version).toBeGreaterThan(before);
    expect((await getSyncMeta(ACCOUNT)).dirty).toBe(false);

    await (await use('b')).pull(ACCOUNT);
    const restored = await getWorkspace(ACCOUNT);
    expect(names(restored)).toEqual(['Keep']);
    expect(promptIds(restored)).toEqual([]);
  });

  it('wins over the deletion on a device with its own unsynced edit', async () => {
    await wrongDeletion();
    await restoreVersion(CONFIG, ACCOUNT, await earlier(), PASSPHRASE);

    const b = await use('b');
    await addPrompt('offline');
    await b.pull(ACCOUNT);
    await b.pushNow(ACCOUNT);

    const merged = await getWorkspace(ACCOUNT);
    expect(b.getUnresolvedConflict(ACCOUNT)).toBeUndefined();
    expect(names(merged)).toEqual(['Keep']);
    expect(promptIds(merged)).toEqual(['offline']);
  });

  it('keeps the state from before, and undo brings it back', async () => {
    await wrongDeletion();
    await restoreVersion(CONFIG, ACCOUNT, await earlier(), PASSPHRASE);

    expect((await findSafetyCopy(ACCOUNT))?.resolution).toBe('restore');
    await undoLastConflictDecision(ACCOUNT);
    const undone = await getWorkspace(ACCOUNT);
    expect(names(undone)).toEqual([]);
    expect(promptIds(undone)).toEqual(['later']);
  });

  it('works in a browser without data for the account', async () => {
    await wrongDeletion();
    const version = await earlier();
    await use('new');

    expect(await restoreVersion(CONFIG, ACCOUNT, version, PASSPHRASE)).toEqual({ uploaded: true });
    await (await use('b')).pull(ACCOUNT);
    expect(names(await getWorkspace(ACCOUNT))).toEqual(['Keep']);
  });

  it('changes nothing with a wrong passphrase', async () => {
    await wrongDeletion();
    const [entry] = await listVersions(CONFIG, ACCOUNT);
    await expect(openVersion(CONFIG, ACCOUNT, entry.id, 'another passphrase')).rejects.toThrow(WrongPassphraseError);

    const row = server.row;
    const local = await getWorkspace(ACCOUNT);
    await expect(restoreVersion(CONFIG, ACCOUNT, local, 'another passphrase')).rejects.toThrow(/does not open/);
    expect(server.row).toBe(row);
    expect(await getWorkspace(ACCOUNT)).toEqual(local);
  });

  it('explains a server without history', async () => {
    vi.stubGlobal('fetch', async () => new Response('{}', { status: 404 }));
    await expect(listVersions(CONFIG, ACCOUNT)).rejects.toThrow(/keeps no history/);
  });

  it('is not available to the Gemini page', async () => {
    const response = await send({ action: 'SYNC_HISTORY', accountId: ACCOUNT, ...CONFIG }, gemini);
    expect(response).toMatchObject({ success: false, error: 'forbidden' });
  });

  it('runs from the settings page: list, open, confirm', async () => {
    await wrongDeletion();
    const html = readFileSync('public/settings.html', 'utf8');
    document.body.innerHTML = html.slice(html.indexOf('<main'), html.indexOf('</main>') + 7);
    window.history.replaceState(null, '', `?account=${ACCOUNT}`);
    const { initSettingsPage } = await import('../src/settingsPage');
    await initSettingsPage();
    const byId = (id: string) => document.getElementById(id) as HTMLInputElement;

    byId('gp-history-load').click();
    await vi.waitFor(() => expect(byId('gp-history-pick').hidden).toBe(false));
    const list = byId('gp-history-list') as unknown as HTMLSelectElement;
    // The oldest entry is the one with the project.
    list.value = list.options[list.options.length - 1].value;
    byId('gp-history-open').click();
    await vi.waitFor(() => expect(byId('gp-history-restore').hidden).toBe(false));
    expect(byId('gp-history-summary').textContent).toBe('This version holds 1 project, 0 chats, 0 prompts.');

    byId('gp-history-restore').click();
    await vi.waitFor(() => expect(byId('gp-history-result').textContent).toContain('Restored.'));
    expect(names(await getWorkspace(ACCOUNT))).toEqual(['Keep']);
    expect(byId('gp-undo-info').textContent).toContain('Restore an earlier version');
  });
});
