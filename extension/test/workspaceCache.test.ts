import { afterEach, expect, it, vi } from 'vitest';

vi.mock('../src/shared/account', async (original) => ({
  ...(await original<typeof import('../src/shared/account')>()),
  getRawIdentifierForHash: async () => 'someone@example.com'
}));

import { getWorkspace, saveWorkspace } from '../src/shared/storage';

afterEach(() => vi.restoreAllMocks());

it('decrypts a stored revision once and hands out independent copies', async () => {
  const account = 'b'.repeat(64);
  const key = `workspace_${account}`;
  await saveWorkspace(account, { schemaVersion: 3, accountId: account, version: 0, updatedAt: 1, projects: {}, prompts: [] } as never);
  const older = (await chrome.storage.local.get(key))[key];
  const decrypt = vi.spyOn(crypto.subtle, 'decrypt');

  const first = await getWorkspace(account);
  first.projects.changed = {} as never;
  expect((await getWorkspace(account)).projects).toEqual({});
  expect(decrypt).not.toHaveBeenCalled();

  // A different envelope appears in storage, as after a write by another tab.
  await saveWorkspace(account, await getWorkspace(account));
  await chrome.storage.local.set({ [key]: older });
  expect((await getWorkspace(account)).version).toBe(1);
  expect(decrypt).toHaveBeenCalled();
});
