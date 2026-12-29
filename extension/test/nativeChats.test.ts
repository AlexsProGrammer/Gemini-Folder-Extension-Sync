import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyNativeChatVisibility,
  buildSidebarIndex,
  ensureNativeRowsDraggable,
  HIDDEN_ATTR,
  scanNativeChats
} from '../src/content/dom/nativeChats';
import { ChatRef } from '../src/shared/types';

type RowTag = 'div' | 'li';

const id = (n: number) => `chat${String(n).padStart(6, '0')}`;

/** Sidebar > scroller > list > rows. Chat 1 is pinned (icon beside its link). */
function buildSidebar(count: number, tag: RowTag) {
  const listTag = tag === 'li' ? 'ul' : 'div';
  const rows = Array.from({ length: count }, (_, n) => {
    const pin = n === 1 ? '<gem-icon class="conversation-pin-icon" fonticonname="push_pin"></gem-icon>' : '';
    return `<${tag} class="row" data-row="${n}"><a href="/app/${id(n)}">Chat ${n}</a>${pin}</${tag}>`;
  }).join('');
  document.body.innerHTML = `
    <bard-sidenav><infinite-scroller><${listTag} class="list">${rows}</${listTag}></infinite-scroller></bard-sidenav>`;
  const root = document.querySelector<HTMLElement>('bard-sidenav')!;
  const list = root.querySelector<HTMLElement>('.list')!;
  const row = (n: number) => root.querySelector<HTMLElement>(`[data-row="${n}"]`)!;
  return { root, list, row };
}

function assigned(...numbers: number[]): Map<string, ChatRef> {
  return new Map(
    numbers.map((n) => [
      id(n),
      { conversationId: id(n), title: `Chat ${n}`, isPinned: false, projectId: 'p1', updatedAt: 1, lastUrl: `/app/${id(n)}` }
    ])
  );
}

beforeEach(() => {
  // happy-dom has no layout: rows are row-sized, containers are tall.
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const height = this.matches('.row, a') ? 36 : 800;
    return { x: 0, y: 0, top: 0, left: 0, width: 280, height, right: 280, bottom: height } as DOMRect;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

/** Counts URL parses and link href reads, so the test does not depend on timing. */
function countWork() {
  const work = { parses: 0, hrefReads: 0 };
  const NativeURL = URL;
  vi.stubGlobal(
    'URL',
    class extends NativeURL {
      constructor(input: string | URL, base?: string | URL) {
        super(input, base);
        work.parses += 1;
      }
    }
  );
  const href = Object.getOwnPropertyDescriptor(HTMLAnchorElement.prototype, 'href')!;
  vi.spyOn(HTMLAnchorElement.prototype, 'href', 'get').mockImplementation(function (this: HTMLAnchorElement) {
    work.hrefReads += 1;
    // happy-dom parses a URL inside this getter; only the extension's own count.
    const { parses } = work;
    const value = href.get!.call(this) as string;
    work.parses = parses;
    return value;
  });
  return work;
}

const CHATS = 500;

describe('sidebar scan cost', () => {
  it('stays linear for a full rescan', () => {
    const { root, list } = buildSidebar(CHATS, 'div');
    const chats = assigned(0, 2, 4);
    const work = countWork();

    const index = buildSidebarIndex(root);
    ensureNativeRowsDraggable(root, list, index);
    scanNativeChats(list, chats, index);
    applyNativeChatVisibility(root, chats, index);

    expect(work.parses).toBeLessThanOrEqual(5 * CHATS);
    expect(work.hrefReads).toBeLessThanOrEqual(20 * CHATS);
  });

  it('stays linear when visibility is applied on its own', () => {
    const { root } = buildSidebar(CHATS, 'div');
    const work = countWork();

    applyNativeChatVisibility(root, assigned(0, 2, 4));

    expect(work.parses).toBeLessThanOrEqual(5 * CHATS);
    expect(work.hrefReads).toBeLessThanOrEqual(20 * CHATS);
  });

  it('re-parses a reused row whose href changed', () => {
    const { root, row } = buildSidebar(3, 'div');
    applyNativeChatVisibility(root, assigned(9));
    expect(row(0).hasAttribute(HIDDEN_ATTR)).toBe(false);

    row(0).querySelector('a')!.setAttribute('href', `/app/${id(9)}`);
    applyNativeChatVisibility(root, assigned(9));
    expect(row(0).hasAttribute(HIDDEN_ATTR)).toBe(true);
  });
});

describe.each<RowTag>(['div', 'li'])('native chat rows as <%s>', (tag) => {
  it('hides assigned chats only, and unhides them again', () => {
    const { root, row } = buildSidebar(5, tag);

    applyNativeChatVisibility(root, assigned(0, 3));
    expect([0, 1, 2, 3, 4].map((n) => row(n).hasAttribute(HIDDEN_ATTR))).toEqual([true, false, false, true, false]);

    // A second pass over already hidden rows keeps them hidden.
    applyNativeChatVisibility(root, assigned(0, 3));
    expect(row(0).hasAttribute(HIDDEN_ATTR)).toBe(true);

    applyNativeChatVisibility(root, assigned(3));
    expect(row(0).hasAttribute(HIDDEN_ATTR)).toBe(false);
  });

  it('hides a pinned row together with its pin icon', () => {
    const { root, list, row } = buildSidebar(3, tag);

    applyNativeChatVisibility(root, assigned(1));

    expect(row(1).hasAttribute(HIDDEN_ATTR)).toBe(true);
    expect(row(1).querySelector('gem-icon')).not.toBeNull();
    expect(scanNativeChats(list, new Map()).updates.map((chat) => chat.isPinned)).toEqual([false, true, false]);
  });

  it('never hides the shared list container', () => {
    for (const count of [1, 3]) {
      const { root, list } = buildSidebar(count, tag);
      // Even a list small enough to pass the geometry check must stay visible.
      list.classList.add(count > 1 ? 'row' : 'list');

      applyNativeChatVisibility(root, assigned(0, 1, 2));

      expect(list.hasAttribute(HIDDEN_ATTR)).toBe(false);
    }
  });

  it('treats a row with two links to the same chat as one row', () => {
    const { root, list, row } = buildSidebar(3, tag);
    row(0).insertAdjacentHTML('beforeend', `<a href="/app/${id(0)}">menu</a>`);

    applyNativeChatVisibility(root, assigned(0));
    ensureNativeRowsDraggable(root, list);

    expect(row(0).hasAttribute(HIDDEN_ATTR)).toBe(true);
    expect(root.querySelectorAll(`[${HIDDEN_ATTR}]`)).toHaveLength(1);
    expect(scanNativeChats(list, new Map()).conversationIds.size).toBe(3);
  });

  it('makes every row draggable', () => {
    const { root, list, row } = buildSidebar(3, tag);

    ensureNativeRowsDraggable(root, list);

    expect([0, 1, 2].every((n) => row(n).draggable)).toBe(true);
  });
});
