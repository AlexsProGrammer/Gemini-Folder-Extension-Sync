import { readFileSync } from 'node:fs';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/shared/account', async (original) => ({
  ...(await original<typeof import('../src/shared/account')>()),
  getRawIdentifierForHash: async () => 'someone@example.com'
}));

import { SyncEngine, syncEngine, SYNC_CONFLICT_EVENT } from '../src/shared/syncEngine';
import { bus, on } from '../src/shared/eventBus';
import { createEmptyWorkspace, saveFeatureSettings, saveWorkspace, getSyncSettings } from '../src/shared/storage';
import { checkServerUrl } from '../src/shared/serverOrigin';
import { injectProjectsSection } from '../src/content/dom/anchors';
import { getClosedShadow, trackEventsInside } from '../src/content/dom/shadowRoots';
import { openSettingsModal } from '../src/content/ui/modals/settingsModal';
import { openConflictModal } from '../src/content/ui/modals/conflictModal';
import { createProjectsPanel } from '../src/content/ui/projectsPanel';
import { resolveActiveAccountHash } from '../src/content/accountWatcher';

const ACCOUNT = 'a'.repeat(64);
const API_KEY = 'secret-api-key';
const PASSPHRASE = 'secret-passphrase';

type Listener = (message: unknown, sender: unknown, respond: (value: unknown) => void) => boolean;
let listener: Listener;
const sent: unknown[] = [];
const tabMessages: Array<[number, unknown]> = [];

const gemini = { id: 'test-extension', url: 'https://gemini.google.com/app', tab: { id: 1 } };
const ownPage = { id: 'test-extension', url: 'chrome-extension://test-extension/settings.html' };

function send(message: unknown, sender: unknown = gemini): Promise<any> {
  return new Promise((resolve) => listener(message, sender, resolve));
}

beforeAll(async () => {
  chrome.runtime.onMessage.addListener = (fn: any) => { listener = fn; };
  Object.assign(chrome, {
    permissions: { contains: async () => true, request: async () => true },
    tabs: {
      create: vi.fn(async () => ({})),
      query: async () => [{ id: 1 }, { id: 2 }],
      sendMessage: async (id: number, message: unknown) => { tabMessages.push([id, message]); }
    }
  });
  await import('../src/background');
});

beforeEach(async () => {
  Object.assign(chrome.runtime, {
    sendMessage: async (message: unknown) => {
      sent.push(message);
      return send(message);
    }
  });
  await chrome.storage.local.remove(Object.keys(await chrome.storage.local.get(null)));
  sent.length = 0;
  tabMessages.length = 0;
});

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe('private events', () => {
  const OLD_EVENTS = [
    'gemini-workspace:sync-conflict',
    'gemini-workspace:sync-status',
    'gemini-workspace:workspace-updated',
    'gemini-workspace:account-changed',
    'gemini-workspace:vault-locked',
    'gemini-projects:feature-settings-changed'
  ];

  it('sends nothing to window during save, sync, conflict and account change', async () => {
    const onWindow = vi.fn();
    const onBus: string[] = [];
    for (const name of OLD_EVENTS) {
      window.addEventListener(name, onWindow);
      document.addEventListener(name, onWindow);
      bus.addEventListener(name, () => onBus.push(name));
    }

    await saveWorkspace(ACCOUNT, createEmptyWorkspace(ACCOUNT));
    await saveFeatureSettings({ autoApplyProjectInstructions: true, showInstructionsButton: false, debugLogging: false });

    const engine = new SyncEngine();
    const local = createEmptyWorkspace(ACCOUNT);
    const remote = { ...local, version: 9 };
    await (engine as any).handleConflict(ACCOUNT, local, remote);
    await engine.resolveConflictResolution('keep_remote', { localState: local, remoteState: remote }, ACCOUNT);

    for (const name of ['someone@example.com', 'other@example.com']) {
      document.body.innerHTML =
        `<a href="https://accounts.google.com/SignOutOptions" aria-label="Google Account: ${name}"></a>`;
      await resolveActiveAccountHash();
    }

    expect(onWindow).not.toHaveBeenCalled();
    expect(onBus).toEqual(expect.arrayContaining([
      'gemini-workspace:sync-conflict',
      'gemini-workspace:sync-status',
      'gemini-workspace:workspace-updated',
      'gemini-workspace:account-changed',
      'gemini-projects:feature-settings-changed'
    ]));
  });

  it('keeps the conflict data out of the event', async () => {
    const details: unknown[] = [];
    const off = on(SYNC_CONFLICT_EVENT, (detail) => details.push(detail));
    const engine = new SyncEngine();
    const state = createEmptyWorkspace(ACCOUNT);
    await (engine as any).handleConflict(ACCOUNT, state, state);
    off();
    expect(details).toEqual([{ accountId: ACCOUNT }]);
    expect(engine.getUnresolvedConflict(ACCOUNT)).toBeDefined();
  });

  it('passes status changes to the other tabs through the background script', async () => {
    new SyncEngine().setLockedState(ACCOUNT);
    await vi.waitFor(() => expect(tabMessages).toHaveLength(1));
    expect(tabMessages[0][0]).toBe(2);
    expect(tabMessages[0][1]).toMatchObject({ action: 'SYNC_STATUS_CHANGED', detail: { accountId: ACCOUNT, status: 'locked' } });
  });
});

function createPanel() {
  const sidebar = document.createElement('div');
  document.body.appendChild(sidebar);
  const { host, shadow, overlayShadow } = injectProjectsSection(sidebar, null);
  const noop = () => undefined;
  const panel = createProjectsPanel(new Proxy({ shadow, overlayShadow } as any, {
    get: (target, key) => (key in target ? target[key] : noop)
  }));
  return { host, shadow, overlayShadow, panel };
}

describe('closed shadow roots', () => {
  it('hides the panel and overlay from the page', () => {
    const { host, shadow, overlayShadow } = createPanel();
    expect(host.shadowRoot).toBeNull();
    expect((overlayShadow.host as HTMLElement).shadowRoot).toBeNull();
    expect(getClosedShadow(host)).toBe(shadow);
  });

  it('replaces a host left behind by an earlier content script', () => {
    const stale = document.createElement('div');
    stale.id = 'gemini-projects-host';
    stale.attachShadow({ mode: 'closed' });
    document.body.appendChild(stale);
    const { host } = createPanel();
    expect(host).not.toBe(stale);
    expect(stale.isConnected).toBe(false);
  });

  it('opens nothing for a forged conflict event on window', () => {
    const { overlayShadow } = createPanel();
    const state = createEmptyWorkspace(ACCOUNT);
    window.dispatchEvent(new CustomEvent(SYNC_CONFLICT_EVENT, {
      detail: { accountId: ACCOUNT, localState: state, remoteState: state }
    }));
    expect(overlayShadow.getElementById('gp-sync-conflict-root')).toBeNull();
    expect(document.getElementById('gp-sync-conflict-root')).toBeNull();
  });

  it('opens the conflict dialog inside the overlay', () => {
    const state = createEmptyWorkspace(ACCOUNT);
    openConflictModal({ localState: state, remoteState: state }, () => undefined);
    expect(document.getElementById('gp-sync-conflict-root')).toBeNull();
    const { overlayShadow } = createPanel();
    expect(overlayShadow.getElementById('gp-sync-conflict-root')).not.toBeNull();
  });

  it('tells events inside a closed root apart from events outside', () => {
    const host = document.createElement('div');
    const root = host.attachShadow({ mode: 'closed' });
    const menu = root.appendChild(document.createElement('div'));
    const item = menu.appendChild(document.createElement('button'));
    document.body.appendChild(host);
    const startedInMenu = trackEventsInside(menu, 'click');
    const results: boolean[] = [];
    const record = (event: Event) => results.push(startedInMenu(event));
    document.addEventListener('click', record);
    item.click();
    document.body.click();
    document.removeEventListener('click', record);
    expect(results).toEqual([true, false]);
  });

  it('keeps chat rows draggable', async () => {
    const { shadow, panel } = createPanel();
    panel.render({
      projects: [{ id: 'p', name: 'p', icon: 'default', kind: 'project', parentId: null, sortIndex: 0 }],
      chatIndex: new Map([['abc123', { conversationId: 'abc123', title: 't', projectId: 'p', updatedAt: 1, lastUrl: '/app/abc123' }]]),
      collapsedProjectIds: new Set(),
      nativeConversationIds: new Set(),
      uiPrefs: { projectsCollapsed: false, foldersCollapsed: false },
      ui: { createModalOpen: false, contextMenuOpen: false, pendingMoveConversationId: null }
    } as never);
    const row = shadow.getElementById('gp-panel-root')!.querySelector<HTMLElement>('[data-gp-chat-id="abc123"]')!;
    const data = new Map<string, string>();
    const event = new Event('dragstart', { bubbles: true, composed: true });
    Object.assign(event, { dataTransfer: { setData: (type: string, value: string) => data.set(type, value) } });
    row.dispatchEvent(event);
    expect(data.get('application/x-gp-chat-id')).toBe('abc123');
  });
});

describe('secrets stay out of the Gemini page', () => {
  it('shows no key, passphrase or account in the dialog', async () => {
    await chrome.storage.local.set({
      gemini_sync_settings: {
        serverUrl: 'https://private.example', apiKey: API_KEY,
        useGlobalPassphrase: true, rememberPassphraseOnDisk: true, globalPassphrase: PASSPHRASE
      }
    });
    openSettingsModal(ACCOUNT);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const { overlayShadow } = createPanel();
    const dialog = overlayShadow.getElementById('gp-settings-root')!;
    const values = Array.from(dialog.querySelectorAll('input'), (input) => input.value);
    const content = document.documentElement.outerHTML + dialog.innerHTML + values.join();
    for (const secret of [API_KEY, PASSPHRASE, 'private.example', 'someone@example.com']) {
      expect(content).not.toContain(secret);
    }
    expect(dialog.querySelector('input[type="password"]')).toBeNull();

    dialog.querySelector<HTMLButtonElement>('[data-gp-action="open-sync-settings"]')!.click();
    await vi.waitFor(() => expect(chrome.tabs.create).toHaveBeenCalledWith({
      url: `chrome-extension://test-extension/settings.html?account=${ACCOUNT}`
    }));
  });

  it('saves the settings from the extension page, asking for permission in the click', async () => {
    vi.stubGlobal('fetch', async () => new Response(null, { status: 404 }));
    const request = vi.fn(async () => true);
    Object.assign((chrome as any).permissions, { request });
    Object.assign(chrome.runtime, { sendMessage: (message: unknown) => send(message, ownPage) });

    const html = readFileSync('public/settings.html', 'utf8');
    document.body.innerHTML = html.slice(html.indexOf('<main'), html.indexOf('</main>') + 7);
    window.history.replaceState(null, '', `?account=${ACCOUNT}`);
    const { initSettingsPage } = await import('../src/settingsPage');
    await initSettingsPage();

    const field = (id: string) => document.getElementById(id) as HTMLInputElement;
    field('gp-server-url').value = 'https://sync.example:8443';
    field('gp-api-key').value = API_KEY;
    field('gp-passphrase').value = PASSPHRASE;
    field('gp-save').click();
    expect(request).toHaveBeenCalledWith({ origins: ['https://sync.example/*'] });

    await vi.waitFor(() => expect(field('gp-save-result').textContent).toContain('Saved'));
    expect(await getSyncSettings()).toMatchObject({ apiKey: API_KEY, globalPassphrase: PASSPHRASE });

    field('gp-server-url').value = 'http://public.example';
    field('gp-save').click();
    expect(field('gp-save-result').textContent).toContain('https://');
    expect((await getSyncSettings()).serverUrl).toBe('https://sync.example:8443');
  });
});

describe('message senders', () => {
  const get = { action: 'SYNC_SESSION_GET' };

  it('accepts Gemini and own pages, rejects other sites and unknown senders', async () => {
    expect(await send(get, gemini)).toMatchObject({ ok: true });
    expect(await send(get, ownPage)).toMatchObject({ ok: true });
    for (const sender of [
      { id: 'test-extension', url: 'https://evil.example/' },
      { id: 'test-extension' },
      { id: 'other-extension', url: gemini.url }
    ]) {
      expect(await send(get, sender)).toMatchObject({ success: false, error: 'forbidden' });
    }
  });

  it('allows settings page messages from own pages only', async () => {
    for (const action of ['SYNC_SESSION_CLEAR', 'SYNC_DATA_WIPED', 'SYNC_OPEN_PERMISSION_PAGE', 'SYNC_CHECK_PERMISSION']) {
      expect(await send({ action, origin: 'https://x.example' }, gemini)).toMatchObject({ error: 'forbidden' });
    }
    expect(await send({ action: 'SYNC_DATA_WIPED' }, ownPage)).toEqual({ ok: true });
  });

  it('opens the settings page for a valid account hash only', async () => {
    expect(await send({ action: 'SYNC_OPEN_SETTINGS_PAGE', accountId: '../x' })).toMatchObject({ opened: false });
    expect(await send({ action: 'SYNC_OPEN_SETTINGS_PAGE' })).toEqual({ opened: true });
  });
});

describe('http:// servers', () => {
  it.each([
    'http://localhost:3350', 'http://127.0.0.1', 'http://127.8.9.1', 'http://10.0.0.5',
    'http://172.16.0.1', 'http://172.31.255.1', 'http://192.168.0.2:3350', 'http://169.254.1.1',
    'http://nas.local', 'http://[::1]:3350', 'http://[fd12:3456::1]', 'http://[fc00::1]', 'http://[fe80::1]'
  ])('allows %s with a warning', (url) => {
    expect(checkServerUrl(url)).toMatchObject({ ok: true, warning: expect.any(String) });
  });

  it.each([
    'http://sync.example.com', 'http://8.8.8.8', 'http://172.15.0.1', 'http://172.32.0.1',
    'http://192.169.0.1', 'http://10.example.com', 'http://localhost.example.com',
    'http://192.168.0.1.example.com', 'http://notlocal', 'http://[2001:db8::1]', 'http://[fd::1]'
  ])('refuses %s', (url) => {
    expect(checkServerUrl(url)).toMatchObject({ ok: false, reason: 'insecure' });
  });

  it('allows any https server', () => {
    expect(checkServerUrl('https://sync.example.com')).toEqual({ ok: true });
  });

  it('is enforced by the background script with a clear message', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    for (const action of ['SYNC_PULL', 'SYNC_PUSH', 'SYNC_ENQUEUE_PUSH']) {
      const response = await send({
        action, accountId: ACCOUNT, serverUrl: 'http://sync.example.com', apiKey: 'k',
        data: { version: 1, ciphertext: 'c', iv: 'i', updatedAt: 1 }
      });
      expect(response).toMatchObject({ success: false, error: 'insecure_url', message: expect.stringContaining('https://') });
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('packaging', () => {
  it.each(['scripts/package-store.mjs', 'scripts/package-firefox.ps1'])('%s includes the settings page', (script) => {
    const source = readFileSync(script, 'utf8');
    expect(source).toContain('settings.html');
    expect(source).toContain('settings.js');
  });
});

describe('new passphrases', () => {
  it('needs twelve characters unless the passphrase is already in use', async () => {
    vi.stubGlobal('fetch', async () => new Response(null, { status: 404 }));
    Object.assign((chrome as any).permissions, { request: async () => true });
    Object.assign(chrome.runtime, { sendMessage: (message: unknown) => send(message, ownPage) });
    await chrome.storage.local.remove('gemini_sync_settings');
    await send({ action: 'SYNC_SESSION_CLEAR' }, ownPage);

    const html = readFileSync('public/settings.html', 'utf8');
    document.body.innerHTML = html.slice(html.indexOf('<main'), html.indexOf('</main>') + 7);
    window.history.replaceState(null, '', `?account=${ACCOUNT}`);
    const { initSettingsPage } = await import('../src/settingsPage');
    await initSettingsPage();

    const field = (id: string) => document.getElementById(id) as HTMLInputElement;
    field('gp-server-url').value = 'https://sync.example';
    field('gp-api-key').value = API_KEY;
    field('gp-passphrase').value = 'short';
    field('gp-save').click();
    await vi.waitFor(() => expect(field('gp-save-result').textContent).toContain('at least 12'));
    expect((await getSyncSettings()).globalPassphrase).toBeUndefined();

    await chrome.storage.local.set({
      gemini_sync_settings: {
        serverUrl: 'https://sync.example', apiKey: API_KEY,
        useGlobalPassphrase: true, rememberPassphraseOnDisk: true, globalPassphrase: 'short'
      }
    });
    field('gp-save').click();
    await vi.waitFor(() => expect(field('gp-save-result').textContent).toContain('Saved'));

    const change = (current: string) => {
      field('gp-old-passphrase').value = current;
      field('gp-new-passphrase').value = PASSPHRASE;
      field('gp-repeat-passphrase').value = PASSPHRASE;
      field('gp-change').click();
    };
    change('wrong');
    await vi.waitFor(() => expect(field('gp-change-result').textContent).toContain('wrong'));
    expect((await getSyncSettings()).globalPassphrase).toBe('short');

    change('short');
    await vi.waitFor(() => expect(field('gp-change-result').textContent).toContain('Passphrase changed'));
    expect((await getSyncSettings()).globalPassphrase).toBe(PASSPHRASE);
  });
});
