import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isChatKebabButton, waitForMenuRoot } from '../src/content/dom/menus';
import { subscribePageChanges } from '../src/content/dom/pageObserver';
import { decryptWorkspace, deriveWorkspaceKey, encryptWorkspace } from '../src/shared/crypto';
import type { WorkspacePayload } from '../src/shared/types';

beforeEach(() => {
  // happy-dom has no layout.
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 0, y: 0, top: 0, left: 0, width: 280, height: 36, right: 280, bottom: 36
  } as DOMRect);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

describe('clicks', () => {
  it('does not search the conversation when the click is outside the sidebar', () => {
    const turns = Array.from({ length: 150 }, (_, n) => `<model-response><div>Answer ${n}</div></model-response>`);
    document.body.innerHTML = `<main><div class="chat">${turns.join('')}</div></main>`;
    const search = vi.spyOn(Element.prototype, 'querySelectorAll');

    expect(isChatKebabButton(document.querySelector<HTMLElement>('.chat')!)).toBe(false);
    expect(search).not.toHaveBeenCalled();
  });

  it.each(['div', 'li'])('recognizes a sidebar menu button in a <%s> row', (tag) => {
    document.body.innerHTML = `
      <bard-sidenav><div class="list">
        <${tag}><a href="/app/chat000001">One</a><button aria-haspopup="menu"><span>⋮</span></button></${tag}>
        <${tag}><a href="/app/chat000002">Two</a><button aria-haspopup="menu"><span>⋮</span></button></${tag}>
      </div></bard-sidenav>`;

    expect(isChatKebabButton(document.querySelector<HTMLElement>('button span')!)).toBe(true);
    expect(isChatKebabButton(document.querySelector<HTMLElement>('a')!)).toBe(false);
  });
});

describe('menu search', () => {
  it('finds a menu that opens after the click without walking the document', async () => {
    document.body.innerHTML = '<div class="cdk-overlay-container"></div>';
    const walk = vi.spyOn(document, 'createTreeWalker');

    // happy-dom runs animation frames immediately, so allow many of them.
    const found = waitForMenuRoot(undefined, 100_000);
    setTimeout(() => {
      document.querySelector('.cdk-overlay-container')!.innerHTML =
        '<div role="menu"><button data-test-id="pin-button"></button><button data-test-id="rename-button"></button></div>';
    }, 5);

    expect((await found)?.getAttribute('role')).toBe('menu');
    expect(walk).not.toHaveBeenCalled();
  });
});

describe('response folding', () => {
  const text = 'A long answer sentence. '.repeat(30);

  async function start(markup: string) {
    vi.resetModules();
    vi.useFakeTimers();
    window.history.pushState({}, '', '/app/conversation01');
    document.body.innerHTML = `<main>${markup}</main>`;
    const { initGeminiResponseFolding } = await import('../src/content/gemini/responseFolding');
    initGeminiResponseFolding();
    await vi.advanceTimersByTimeAsync(3000);
  }

  const buttons = () => Array.from(document.querySelectorAll<HTMLButtonElement>('.gp-rf-button'));
  const collapsed = () => Array.from(document.querySelectorAll('.gp-rf-collapsed'));

  it('keeps a response without an id folded and then leaves the DOM alone', async () => {
    await start(`<model-response><div class="markdown">${text}</div></model-response>`);
    buttons()[0].click();
    await vi.advanceTimersByTimeAsync(1000);

    let changes = 0;
    const observer = new MutationObserver((records) => (changes += records.length));
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    // An unrelated change forces another scan.
    document.querySelector('main')!.appendChild(document.createElement('span'));
    await vi.advanceTimersByTimeAsync(5000);
    observer.disconnect();

    expect(collapsed()).toHaveLength(1);
    expect(changes).toBe(1);
  });

  it('folds two responses below one shared id separately', async () => {
    const response = (label: string) => `<model-response><div class="markdown">${label} ${text}</div></model-response>`;
    await start(`<div id="shared-turn-container">${response('First')}${response('Second')}</div>`);
    expect(buttons()).toHaveLength(2);

    buttons()[1].click();
    await vi.advanceTimersByTimeAsync(1000);
    document.querySelector('main')!.appendChild(document.createElement('span'));
    await vi.advanceTimersByTimeAsync(1000);

    expect(collapsed()).toHaveLength(1);
    expect(collapsed()[0].textContent).toContain('Second');
  });
});

describe('page observer', () => {
  const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

  it('ignores streamed text but reports other changes', async () => {
    document.body.innerHTML = '<model-response><div></div></model-response><button aria-label="Stop response"></button>';
    const callback = vi.fn();
    const unsubscribe = subscribePageChanges(callback, 0);

    document.querySelector('model-response div')!.appendChild(document.createElement('p'));
    await settle();
    expect(callback).not.toHaveBeenCalled();

    document.body.appendChild(document.createElement('div'));
    await settle();
    expect(callback).toHaveBeenCalledTimes(1);
    unsubscribe();
  });
});

describe('encryption round trip', () => {
  const workspace = (noteLength: number): WorkspacePayload => {
    // Random characters so that compression cannot shrink the large case away.
    let notes = '';
    while (notes.length < noteLength) notes += Math.random().toString(36).slice(2);
    return {
      schemaVersion: 3,
      accountId: 'a'.repeat(64),
      version: 1,
      updatedAt: 1,
      projects: noteLength
        ? { p: { id: 'p', name: 'P', icon: 'default', notes, kind: 'project', order: 0, sortIndex: 0, createdAt: 1, updatedAt: 1 } as never }
        : {},
      prompts: [],
      chats: {}
    };
  };

  it.each([0, 200, 5 * 1024 * 1024])('returns the same data with %i characters of notes', async (length) => {
    const key = await deriveWorkspaceKey('passphrase', 'a'.repeat(64));
    const original = workspace(length);
    const { ciphertext, iv } = await encryptWorkspace(original, key);
    const restored = await decryptWorkspace(ciphertext, iv, key);

    expect(restored.projects).toMatchObject(original.projects);
    expect(restored.version).toBe(1);
  }, 30_000);
});
