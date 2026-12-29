import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/shared/account', async (original) => ({
  ...(await original<typeof import('../src/shared/account')>()),
  getRawIdentifierForHash: async () => 'someone@example.com'
}));

import {
  DEFAULT_KDF_ROUNDS,
  deriveWorkspaceKey,
  encryptTextWithPassphrase,
  encryptWorkspace,
  generatePassphrase,
  SyncKey
} from '../src/shared/crypto';
import { createBackup, importData } from '../src/shared/backup';
import { getWorkspace, syncKdfStore } from '../src/shared/storage';
import { createEmptyWorkspace } from '../src/shared/storage';
import type { WorkspacePayload } from '../src/shared/types';

const ACCOUNT = 'a'.repeat(64);

const workspace = (): WorkspacePayload => ({
  ...createEmptyWorkspace(ACCOUNT),
  prompts: [{ id: 'p', title: 'Private title', content: 'Private text', createdAt: 1, updatedAt: 1 }] as never
});

/** A `GPS2` blob that holds a workspace. */
async function newFormat(passphrase: string) {
  return encryptTextWithPassphrase(JSON.stringify(workspace()), passphrase);
}

const rounds = (ciphertext: string) =>
  new DataView(Uint8Array.from(atob(ciphertext), (c) => c.charCodeAt(0)).buffer).getUint32(4);

const salt = (ciphertext: string) => atob(ciphertext).slice(8, 24);

function withRounds(ciphertext: string, value: number): string {
  const bytes = Uint8Array.from(atob(ciphertext), (c) => c.charCodeAt(0));
  new DataView(bytes.buffer).setUint32(4, value);
  return btoa(String.fromCharCode(...bytes));
}

afterEach(async () => {
  vi.restoreAllMocks();
  await chrome.storage.local.remove(Object.keys(await chrome.storage.local.get(null)));
});

describe('formats', () => {
  it('reads the old format', async () => {
    const old = await encryptWorkspace(workspace(), await deriveWorkspaceKey('secret', ACCOUNT));
    const key = await SyncKey.create('secret', ACCOUNT);
    expect((await key.decrypt(old.ciphertext, old.iv)).prompts).toHaveLength(1);
  });

  it('writes and reads the new format', async () => {
    const sealed = await newFormat('secret');
    expect(atob(sealed.ciphertext).slice(0, 4)).toBe('GPS2');
    expect(rounds(sealed.ciphertext)).toBe(DEFAULT_KDF_ROUNDS);

    const key = await SyncKey.create('secret', ACCOUNT);
    expect(key.isReady(sealed.ciphertext)).toBe(false);
    expect((await key.decrypt(sealed.ciphertext, sealed.iv)).prompts).toHaveLength(1);
    expect(key.isReady(sealed.ciphertext)).toBe(true);
  });

  it('writes server data in the new format with one salt per account', async () => {
    const first = await (await SyncKey.create('secret', ACCOUNT, syncKdfStore(ACCOUNT))).encrypt(workspace());
    const second = await (await SyncKey.create('secret', ACCOUNT, syncKdfStore(ACCOUNT))).encrypt(workspace());
    expect(rounds(first.ciphertext)).toBe(DEFAULT_KDF_ROUNDS);
    expect(salt(second.ciphertext)).toBe(salt(first.ciphertext));
  });

  it('takes the salt of downloaded data over its own', async () => {
    const one = await SyncKey.create('secret', ACCOUNT, syncKdfStore(ACCOUNT));
    await one.encrypt(workspace());
    const remote = await newFormat('secret');

    await one.decrypt(remote.ciphertext, remote.iv);

    expect(salt((await one.encrypt(workspace())).ciphertext)).toBe(salt(remote.ciphertext));
  });

  it('reports a wrong passphrase', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const old = await encryptWorkspace(workspace(), await deriveWorkspaceKey('secret', ACCOUNT));
    const key = await SyncKey.create('wrong', ACCOUNT);
    await expect(key.decrypt(old.ciphertext, old.iv)).rejects.toMatchObject({ name: 'OperationError' });
    const sealed = await newFormat('secret');
    await expect(key.decrypt(sealed.ciphertext, sealed.iv)).rejects.toMatchObject({ name: 'OperationError' });
  });

  it.each([1, 99_999, 5_000_001, 0xffffffff])('does not derive a key with %i rounds', async (value) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const sealed = await newFormat('secret');
    const key = await SyncKey.create('secret', ACCOUNT);
    const derive = vi.spyOn(crypto.subtle, 'deriveKey');

    await expect(key.decrypt(withRounds(sealed.ciphertext, value), sealed.iv)).rejects.toMatchObject({
      name: 'UnsupportedEncryptionError'
    });
    expect(derive.mock.calls.map(([algorithm]) => (algorithm as Pbkdf2Params).iterations)).not.toContain(value);
  });
});

describe('backups', () => {
  const file = (text: string) => new File([text], 'backup.json');
  const PASSPHRASE = 'backup-passphrase';

  async function storedBackup(passphrase?: string): Promise<string> {
    await chrome.storage.local.set({ [`workspace_${ACCOUNT}`]: workspace() });
    const text = await createBackup(passphrase);
    await chrome.storage.local.remove(Object.keys(await chrome.storage.local.get(null)));
    return text;
  }

  it('restores an encrypted backup', async () => {
    const text = await storedBackup(PASSPHRASE);
    expect(text).not.toContain('Private');

    expect(await importData(file(text))).toMatchObject({ success: false, needsPassphrase: true });
    expect(await importData(file(text), PASSPHRASE)).toMatchObject({ success: true });
    expect((await getWorkspace(ACCOUNT)).prompts).toHaveLength(1);
  });

  it('changes nothing with a wrong passphrase', async () => {
    const text = await storedBackup(PASSPHRASE);
    expect(await importData(file(text), 'wrong')).toMatchObject({ success: false, needsPassphrase: true });
    expect(await chrome.storage.local.get(null)).toEqual({});
  });

  it('restores a readable version 3 backup', async () => {
    const text = await storedBackup();
    expect(JSON.parse(text).version).toBe(3);
    expect(text).toContain('Private title');
    expect(await importData(file(text))).toMatchObject({ success: true });
  });
});

describe('generated passphrase', () => {
  it('is long and different each time', () => {
    const first = generatePassphrase();
    expect(first).toMatch(/^([a-z2-9]{4}-){4}[a-z2-9]{4}$/);
    expect(generatePassphrase()).not.toBe(first);
  });
});
