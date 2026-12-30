import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { countUserTurns } from '../src/content/dom/composerObserver';
import { attachChatMenuEnhancer } from '../src/content/dom/menus';
import { buildSidebarIndex } from '../src/content/dom/nativeChats';
import { createUnpinDetector } from '../src/content/dom/unpinDetector';
import { removeProjectInstructions } from '../src/content/prompts/injector';
import { createInstructionGuard, SEND_SETTLE_MS, VERIFY_DELAY_MS } from '../src/content/prompts/instructionGuard';
import { formatProjectInstructionPrefix } from '../src/content/prompts/composer';

beforeEach(() => {
  // happy-dom has no layout.
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 0, y: 0, top: 0, left: 0, width: 280, height: 36, right: 280, bottom: 36
  } as DOMRect);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete (document as unknown as { execCommand?: unknown }).execCommand;
  document.body.innerHTML = '';
});

describe('instruction guard', () => {
  function setup(conversationId: string | null = 'chat000001') {
    vi.useFakeTimers();
    const page = { conversationId, turns: 0, kept: true };
    const onDeleted = vi.fn();
    const onRejected = vi.fn();
    const composer = document.body.appendChild(document.createElement('div'));
    const guard = createInstructionGuard({
      getConversationId: () => page.conversationId,
      countUserTurns: () => page.turns,
      containsInstructions: () => page.kept,
      onDeleted,
      onRejected
    });
    const answer = async () => {
      const result = guard.mayInsert();
      await vi.advanceTimersByTimeAsync(SEND_SETTLE_MS + 500);
      return result;
    };
    return { page, guard, composer, onDeleted, onRejected, answer };
  }

  it('does not insert again after the user deleted the text', async () => {
    const { guard, composer, onDeleted, answer } = setup();
    guard.inserted(composer);
    expect(await answer()).toBe(false);
    expect(onDeleted).toHaveBeenCalledWith('chat000001');
  });

  it('inserts again after the message was sent', async () => {
    const { page, guard, composer, onDeleted, answer } = setup();
    guard.inserted(composer);
    page.turns = 1;
    expect(await answer()).toBe(true);
    expect(await answer()).toBe(true);
    expect(onDeleted).not.toHaveBeenCalled();
  });

  it('does not take the first message on the start page for a deletion', async () => {
    const { page, guard, composer, onDeleted } = setup(null);
    guard.inserted(composer);
    const result = guard.mayInsert();
    await vi.advanceTimersByTimeAsync(600);
    page.conversationId = 'chat000002';
    await vi.advanceTimersByTimeAsync(600);
    expect(await result).toBe(true);
    expect(onDeleted).not.toHaveBeenCalled();
  });

  it('gives up after one attempt when the editor rejects the text', async () => {
    const { page, guard, composer, onRejected } = setup();
    guard.inserted(composer);
    page.kept = false;
    await vi.advanceTimersByTimeAsync(VERIFY_DELAY_MS);
    expect(onRejected).toHaveBeenCalledTimes(1);
  });

  it('allows a new insertion after a reset', async () => {
    const { guard, composer, answer } = setup();
    guard.inserted(composer);
    guard.reset();
    expect(await answer()).toBe(true);
  });
});

describe('counting user messages', () => {
  it('counts a message once although several selectors match it', () => {
    document.body.innerHTML = `<main>
      <user-query><div class="user-query-container"><div class="query-container">One</div></div></user-query>
      <user-query><div class="user-query-container">Two</div></user-query></main>`;
    expect(countUserTurns()).toBe(2);
  });
});

describe('removing the instruction block', () => {
  /** Stands in for the editor's delete command, which happy-dom lacks. */
  function stubDelete() {
    const command = vi.fn(() => {
      window.getSelection()!.getRangeAt(0).deleteContents();
      return true;
    });
    (document as unknown as { execCommand: unknown }).execCommand = command;
    return command;
  }

  const block = formatProjectInstructionPrefix('Be brief.');

  it('keeps the lines and formatting of the user in a paragraph editor', () => {
    const lines = block.split('\n').slice(0, -2).map((line) => `<p>${line}</p>`).join('');
    document.body.innerHTML =
      `<div id="c" contenteditable="true"><p>before</p>${lines}<p><br></p><p>after <b>bold</b></p><p>last</p></div>`;
    const command = stubDelete();
    const composer = document.getElementById('c')!;

    removeProjectInstructions(composer);

    expect(command).toHaveBeenCalledWith('delete');
    const kept = Array.from(composer.querySelectorAll('p'))
      .map((line) => line.innerHTML)
      .filter(Boolean);
    expect(kept).toEqual(['before', 'after <b>bold</b>', 'last']);
  });

  it('keeps line breaks in a plain text editor', () => {
    document.body.innerHTML = '<div id="c" contenteditable="true"></div>';
    const composer = document.getElementById('c')!;
    composer.textContent = `mine\n${block}first\n\nsecond`;
    stubDelete();

    removeProjectInstructions(composer);

    expect(composer.textContent).toBe('mine\nfirst\n\nsecond');
  });

  it('falls back to replacing the text when the command is rejected', () => {
    document.body.innerHTML = '<div id="c" contenteditable="true"></div>';
    const composer = document.getElementById('c')!;
    composer.textContent = `${block}draft`;

    removeProjectInstructions(composer);

    expect(composer.textContent).toBe('draft');
  });
});

describe('unpinning', () => {
  const PIN = '<gem-icon class="conversation-pin-icon" fonticonname="push_pin"></gem-icon>';

  function scan(detector: ReturnType<typeof createUnpinDetector>, pinned: boolean) {
    document.body.innerHTML = `<bard-sidenav><div class="list">
      <li><a href="/app/chat000001">One</a>${pinned ? PIN : ''}</li>
      <li><a href="/app/chat000002">Two</a></li></div></bard-sidenav>`;
    const root = document.querySelector<HTMLElement>('bard-sidenav')!;
    return detector.scan(root, buildSidebarIndex(root));
  }

  it('unpins only after two scans in a row without the icon', () => {
    const detector = createUnpinDetector();
    scan(detector, true);
    expect(scan(detector, false)).toEqual({ unpinned: new Set(), pending: true });
    expect(scan(detector, true).unpinned.size).toBe(0);
    expect(scan(detector, false).unpinned.size).toBe(0);
    expect(scan(detector, false).unpinned).toEqual(new Set(['chat000001']));
  });

  it('leaves chats alone that were never seen with the icon', () => {
    const detector = createUnpinDetector();
    scan(detector, false);
    expect(scan(detector, false)).toEqual({ unpinned: new Set(), pending: false });
  });
});

describe('browser menu', () => {
  it('stays reachable with Shift + right-click', () => {
    document.body.innerHTML =
      '<bard-sidenav><div class="list"><li><a href="/app/chat000001">One</a></li></div></bard-sidenav>';
    attachChatMenuEnhancer({
      getChatProjectId: () => null,
      getProjectName: () => '',
      onPickTarget: () => {},
      onRemoveChat: () => {},
      onToggleChatPin: () => {},
      onMenuClosed: () => {},
      onFallbackMenu: () => {}
    });
    const link = document.querySelector('a')!;
    const rightClick = (shiftKey: boolean) => {
      const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'shiftKey', { value: shiftKey });
      link.dispatchEvent(event);
      return event.defaultPrevented;
    };

    expect(rightClick(true)).toBe(false);
    expect(rightClick(false)).toBe(true);
  });
});
