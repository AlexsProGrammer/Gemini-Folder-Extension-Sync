import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  debugAccountIdentity,
  getAccountIdHash,
  getFallbackAccountHash,
  resetStickyAccountIdentities,
  resolveAccount
} from '../src/shared/account';
import {
  confirmRememberedAccount,
  getAccountState,
  isAccountConfirmed,
  resolveActiveAccountHash
} from '../src/content/accountWatcher';
import { declineFallbackMerge, findFallbackWorkspace, mergeFallbackWorkspace } from '../src/content/fallbackWorkspace';
import { SEED_PROMPTS } from '../src/content/prompts/seeds';
import { createEmptyWorkspace, getWorkspace, saveWorkspace, seedWorkspacePrompts } from '../src/shared/storage';
import { SyncEngine } from '../src/shared/syncEngine';

const ALICE = 'alice@example.com';
const BOB = 'bob@example.com';

function accountButton(email: string): string {
  return `<a href="https://accounts.google.com/SignOutOptions?hl=en" aria-label="Google Account: Name (${email})"></a>`;
}

function visit(index: number, body: string): void {
  window.history.replaceState(null, '', `/u/${index}/app`);
  document.body.innerHTML = body;
}

function project(id: string) {
  return { id, name: id, kind: 'project', parentId: null, icon: 'default', createdAt: 1, updatedAt: 1, sortIndex: 0, order: 0 };
}

beforeEach(async () => {
  await resetStickyAccountIdentities();
  await chrome.storage.local.remove(Object.keys(await chrome.storage.local.get(null)));
});

describe('finding the account', () => {
  it('ignores emails outside the account button', async () => {
    visit(0, `
      <main>${accountButton(BOB)}<p>${BOB}</p></main>
      <div contenteditable="true">${accountButton(BOB)}</div>
      <img alt="${BOB}"><button aria-label="${BOB}"></button><a aria-label="${BOB}"></a>
      <a href="https://evil.example/?u=accounts.google.com/SignOutOptions" aria-label="${BOB}"></a>`);
    expect(await resolveAccount()).toEqual({ state: 'unknown', hash: await getFallbackAccountHash('0') });
  });

  it('keeps one workspace per email when the indices are swapped', async () => {
    const [alice, bob] = [await getAccountIdHash(ALICE), await getAccountIdHash(BOB)];
    for (const [index, email, hash] of [[0, ALICE, alice], [1, BOB, bob], [0, BOB, bob], [1, ALICE, alice]] as const) {
      visit(index, accountButton(email));
      expect(await resolveAccount()).toMatchObject({ state: 'confirmed', hash });
    }
  });

  it('remembers the account of an index while the button is hidden', async () => {
    visit(1, accountButton(ALICE));
    await resolveAccount();
    visit(1, '');
    expect(await resolveAccount()).toEqual({ state: 'remembered', hash: await getAccountIdHash(ALICE) });
  });

  it('accepts only the remembered account when several are shown', async () => {
    visit(0, accountButton(ALICE));
    await resolveAccount();
    visit(0, accountButton(BOB) + accountButton(ALICE));
    expect(await resolveAccount()).toMatchObject({ state: 'confirmed', email: ALICE });
    visit(0, accountButton(BOB) + accountButton('carol@example.com'));
    expect((await resolveAccount()).state).toBe('unknown');
  });

  it('masks emails in the debug report', async () => {
    visit(0, accountButton(ALICE));
    const report = JSON.stringify(await debugAccountIdentity());
    expect(report).toContain('a…@example.com');
    expect(report).not.toContain(ALICE);
  });
});

describe('sync waits for a confirmed account', () => {
  async function requests(hash: string): Promise<unknown[]> {
    await chrome.storage.local.set({ gemini_sync_settings: { serverUrl: 'https://sync.example.com', apiKey: 'k' } });
    const send = vi.fn(async (_message: { action: string }) => ({ success: false, error: 'not_found' }));
    Object.assign(chrome.runtime, { sendMessage: send });
    const engine = new SyncEngine();
    engine.setAccountGate(isAccountConfirmed);
    await engine.setPassphrase(hash, 'passphrase');
    await engine.pull(hash, { force: true });
    await engine.pushNow(hash);
    engine.schedulePush(hash, createEmptyWorkspace(hash));
    await engine.flushPendingPushes();
    return send.mock.calls
      .map(([message]) => message.action)
      .filter((action) => ['SYNC_PULL', 'SYNC_PUSH', 'SYNC_ENQUEUE_PUSH'].includes(action));
  }

  it('sends nothing for an unknown account', async () => {
    visit(2, '');
    const hash = await resolveActiveAccountHash();
    expect(getAccountState()).toBe('unknown');
    expect(await requests(hash)).toEqual([]);
  });

  it('sends nothing for a remembered account until it is confirmed', async () => {
    visit(3, accountButton(ALICE));
    await resolveAccount(); // an earlier page load saw the button
    visit(3, '');
    const hash = await resolveActiveAccountHash();
    expect(getAccountState()).toBe('remembered');
    expect(await requests(hash)).toEqual([]);

    confirmRememberedAccount();
    expect(await requests(hash)).toContain('SYNC_PULL');
  });

  it('stays confirmed when the button disappears again', async () => {
    visit(4, accountButton(BOB));
    const hash = await resolveActiveAccountHash();
    document.body.innerHTML = '';
    expect(await resolveActiveAccountHash()).toBe(hash);
    expect(isAccountConfirmed(hash)).toBe(true);
  });
});

describe('fallback workspace', () => {
  it('claims no legacy data and writes nothing by itself', async () => {
    await chrome.storage.local.set({ gemini_projects_v1: { projects: [{ id: 'p1', name: 'Old' }] } });
    const fallback = await getFallbackAccountHash('0');
    expect((await getWorkspace(fallback)).projects).toEqual({});
    await seedWorkspacePrompts(fallback, SEED_PROMPTS as never);
    expect(Object.keys(await chrome.storage.local.get(null))).toEqual(['gemini_projects_v1']);
  });

  async function setUp() {
    visit(0, accountButton(ALICE));
    const account = (await resolveAccount()).hash;
    const fallback = await getFallbackAccountHash('0');
    await saveWorkspace(account, { ...createEmptyWorkspace(account), projects: { mine: project('mine') } } as never);
    await saveWorkspace(fallback, { ...createEmptyWorkspace(fallback), projects: { old: project('old') } } as never);
    return { account, fallback };
  }

  it('is merged into the account and then removed', async () => {
    const { account, fallback } = await setUp();
    expect(await findFallbackWorkspace(account, '0')).toBe(fallback);
    await mergeFallbackWorkspace(account, fallback);
    expect(Object.keys((await getWorkspace(account)).projects).sort()).toEqual(['mine', 'old']);
    expect(await chrome.storage.local.get(`workspace_${fallback}`)).toEqual({});
    expect(await findFallbackWorkspace(account, '0')).toBeNull();
  });

  it('is kept and not offered again after "Not now"', async () => {
    const { account, fallback } = await setUp();
    await declineFallbackMerge(account, fallback);
    expect(await findFallbackWorkspace(account, '0')).toBeNull();
    expect(Object.keys((await getWorkspace(fallback)).projects)).toEqual(['old']);
  });
});
