import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => ({
  encrypt: vi.fn(async () => ({ ciphertext: 'c', iv: 'i' })),
  enqueue: vi.fn(async () => ({ success: true, superseded: true, data: { version: 1 } })),
  pull: vi.fn(async (): Promise<unknown> => ({ success: false, error: 'server_error', status: 500 }))
}));

vi.mock('../src/shared/crypto', async (original) => ({
  ...(await original<typeof import('../src/shared/crypto')>()),
  encryptWorkspace: calls.encrypt,
  deriveWorkspaceKey: async () => ({}) as CryptoKey
}));
vi.mock('../src/shared/syncClient', () => ({
  requestCancelPendingPush: async () => {},
  requestEnqueuedPush: calls.enqueue,
  requestFlushPendingPushes: async () => {},
  requestRemotePull: calls.pull,
  requestRemotePush: async () => ({ success: true, data: { version: 1 } })
}));
vi.mock('../src/shared/storage', async (original) => ({
  ...(await original<typeof import('../src/shared/storage')>()),
  getSyncConfig: async () => ({ serverUrl: 'https://sync.example', apiKey: 'k' }),
  getSyncMeta: async () => ({ lastSyncedVersion: 0, dirty: true }),
  hasWorkspace: async () => false
}));

import { SyncEngine } from '../src/shared/syncEngine';

const snapshot = (version: number) => ({ version, updatedAt: version }) as never;

async function unlockedEngine() {
  const engine = new SyncEngine();
  await engine.setPassphrase('account', 'secret');
  return engine;
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('push debounce', () => {
  it('encrypts a burst of edits once', async () => {
    const engine = await unlockedEngine();
    for (let version = 1; version <= 5; version += 1) {
      engine.schedulePush('account', snapshot(version));
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(calls.encrypt).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1000);
    expect(calls.encrypt).toHaveBeenCalledTimes(1);
    expect(calls.enqueue).toHaveBeenCalledTimes(1);
  });

  it('dispatches a waiting edit as soon as the page is flushed', async () => {
    const engine = await unlockedEngine();
    engine.schedulePush('account', snapshot(1));
    await vi.advanceTimersByTimeAsync(0);

    await engine.flushPendingPushes();
    expect(calls.enqueue).toHaveBeenCalledTimes(1);
  });
});

describe('logging', () => {
  it('never serializes a server payload', async () => {
    const data = { ciphertext: 'x'.repeat(1000), iv: 'i', version: 1, updatedAt: 1 };
    calls.pull.mockResolvedValueOnce({ success: false, error: 'conflict', serverState: data });
    const stringify = vi.spyOn(JSON, 'stringify');
    const engine = await unlockedEngine();

    await engine.pull('account');

    expect(calls.pull).toHaveBeenCalled();
    expect(stringify.mock.calls.some(([value]) => (value as { serverState?: unknown })?.serverState)).toBe(false);
    stringify.mockRestore();
  });
});
