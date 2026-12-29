import { getConversationId } from './anchors';
import { subscribePageChanges } from './pageObserver';
import { onSpaNavigation } from './spaNavigation';

export interface ComposerObserverCallbacks {
  /**
   * Fired once per blank conversation whose composer is ready. Never fired for
   * conversations that already contain user turns.
   */
  onNewChatReady: (composer: HTMLElement) => void;
  /**
   * Fired whenever a blank composer is ready inside a conversation that
   * already has user turns — for example right after a message is sent, or
   * when an ongoing project chat is opened. Lets the caller re-apply project
   * instructions to the next outgoing message.
   */
  onOngoingChatComposerReady?: (composer: HTMLElement, conversationId: string | null) => void;
  /**
   * Fired when the current conversation id changes (or becomes blank).
   * `previousConversationId` is null when the previous surface was a fresh
   * chat without a conversation id.
   */
  onConversationChanged?: (conversationId: string | null, previousConversationId: string | null) => void;
}

export interface ComposerObserverHandle {
  stop: () => void;
}

/** Selectors that identify a user message turn inside the chat transcript. */
const USER_TURN_SELECTORS = [
  '.user-query-container',
  'user-query-container',
  'user-query',
  '.user-message',
  'user-message',
  '[data-role="user"]',
  '[data-message-author-role="user"]',
  '[data-test-id="user-query"]',
  '[data-testid="user-query"]',
  '.query-container'
] as const;

const EXCLUDED_ROOTS =
  'nav, aside, [role="navigation"], [role="complementary"], #gemini-projects-host, #gemini-projects-overlay, #gp-prompt-picker-root';

const CHECK_DEBOUNCE_MS = 280;
const FIRE_DELAY_MS = 360;

function isVisibleElement(el: HTMLElement): boolean {
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 && rect.height <= 0) return false;
  const style = window.getComputedStyle(el);
  return style.display !== 'none' && style.visibility !== 'hidden';
}

/** Number of visible user messages in the transcript. */
export function countUserTurns(): number {
  const selector = USER_TURN_SELECTORS.join(', ');
  return Array.from(document.querySelectorAll<HTMLElement>(selector)).filter((node) => {
    // One message matches several selectors; count only the outermost element.
    if (node.parentElement?.closest(selector)) return false;
    if (node.closest(EXCLUDED_ROOTS)) return false;
    return isVisibleElement(node) && Boolean((node.textContent || '').trim());
  }).length;
}

export function hasUserTurnsInChat(): boolean {
  return countUserTurns() > 0;
}

export function findChatComposer(): HTMLElement | null {
  const selectors = [
    'rich-textarea div[contenteditable="true"]',
    'rich-textarea [contenteditable="true"]',
    'div[contenteditable="true"][role="textbox"]',
    'textarea[aria-label*="Message"]',
    'textarea[placeholder*="message"]',
    'textarea[placeholder*="Ask"]'
  ];
  for (const selector of selectors) {
    const candidate = document.querySelector<HTMLElement>(selector);
    if (candidate && isVisibleElement(candidate) && !candidate.closest('#gp-prompt-picker-root')) {
      return candidate;
    }
  }
  return null;
}

export function isComposerBlank(composer: HTMLElement): boolean {
  return !(composer.textContent || '').trim();
}

/**
 * Monitors Gemini's chat surface and reports blank composers. Fresh
 * conversations (no user turns yet) fire `onNewChatReady`; ongoing
 * conversations fire `onOngoingChatComposerReady` every time their composer
 * becomes blank again (typically right after a send), which lets the caller
 * re-apply project instructions to the next outgoing message.
 */
export function initComposerObserver(callbacks: ComposerObserverCallbacks): ComposerObserverHandle {
  let lastConversationKey: string | null = null;
  let lastHandledComposer: HTMLElement | null = null;
  let fireTimer: number | null = null;
  let debounceTimer: number | null = null;
  let disposed = false;

  function check(): void {
    if (disposed) return;

    const composer = findChatComposer();
    const conversationId = getConversationId(window.location.href);
    const conversationKey = conversationId ?? 'blank';

    if (conversationKey !== lastConversationKey) {
      const hadKey = lastConversationKey !== null;
      const previousConversationId =
        hadKey && lastConversationKey !== 'blank' ? lastConversationKey : null;
      lastConversationKey = conversationKey;
      lastHandledComposer = null;
      if (fireTimer !== null) {
        window.clearTimeout(fireTimer);
        fireTimer = null;
      }
      if (hadKey) {
        callbacks.onConversationChanged?.(conversationId, previousConversationId);
      }
    }

    if (!composer) return;

    // An occupied composer (user typing) ends the current blank cycle: forget
    // the handled marker so the next blank state — typically right after a
    // send — can trigger another ready callback for the following message.
    if (!isComposerBlank(composer)) {
      if (composer === lastHandledComposer) {
        lastHandledComposer = null;
      }
      if (fireTimer !== null) {
        window.clearTimeout(fireTimer);
        fireTimer = null;
      }
      return;
    }

    if (composer === lastHandledComposer) return;

    if (fireTimer !== null) {
      window.clearTimeout(fireTimer);
    }
    fireTimer = window.setTimeout(() => {
      fireTimer = null;
      if (disposed) return;
      if (composer !== findChatComposer()) {
        lastHandledComposer = null;
        return;
      }
      if (!isComposerBlank(composer)) {
        lastHandledComposer = null;
        return;
      }
      const activeConversationId = getConversationId(window.location.href);
      if (hasUserTurnsInChat()) {
        lastHandledComposer = composer;
        callbacks.onOngoingChatComposerReady?.(composer, activeConversationId);
      } else if (activeConversationId) {
        // Existing conversation whose transcript has not finished rendering yet
        // (e.g. mid-stream reload): leave `lastHandledComposer` unset so
        // `onOngoingChatComposerReady` can fire once user turns mount.
      } else {
        lastHandledComposer = composer;
        callbacks.onNewChatReady(composer);
      }
    }, FIRE_DELAY_MS);
  }

  function scheduleCheck(): void {
    if (debounceTimer !== null) return;
    debounceTimer = window.setTimeout(() => {
      debounceTimer = null;
      check();
    }, CHECK_DEBOUNCE_MS);
  }

  const unsubscribePage = subscribePageChanges(check, CHECK_DEBOUNCE_MS);

  const onFocus = () => scheduleCheck();
  const onInput = () => scheduleCheck();
  const unsubscribeSpa = onSpaNavigation(scheduleCheck);
  window.addEventListener('focus', onFocus);
  document.addEventListener('input', onInput, true);

  check();

  return {
    stop: () => {
      disposed = true;
      unsubscribePage();
      unsubscribeSpa();
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('input', onInput, true);
      if (debounceTimer !== null) window.clearTimeout(debounceTimer);
      if (fireTimer !== null) window.clearTimeout(fireTimer);
    }
  };
}