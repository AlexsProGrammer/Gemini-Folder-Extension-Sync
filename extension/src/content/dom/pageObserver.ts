/**
 * One body-wide MutationObserver shared by everything that only needs to know
 * "the page changed". Each subscriber is called at most once per its own delay.
 */
interface Subscriber {
  callback: () => void;
  delayMs: number;
  timer: number | null;
}

const STOP_BUTTON_SELECTOR =
  'button[aria-label*="Stop" i], button[data-test-id*="stop"], mat-icon[fonticon="stop"]';

const subscribers = new Set<Subscriber>();
let observer: MutationObserver | null = null;

/** Text streaming into an answer changes nothing any subscriber looks for. */
function isStreamingOutput(mutations: MutationRecord[]): boolean {
  const insideResponse = mutations.every((mutation) => {
    const target = mutation.target instanceof Element ? mutation.target : mutation.target.parentElement;
    return Boolean(target?.closest('model-response'));
  });
  return insideResponse && document.querySelector(STOP_BUTTON_SELECTOR) !== null;
}

function notify(mutations: MutationRecord[]): void {
  if (isStreamingOutput(mutations)) return;
  subscribers.forEach((subscriber) => {
    if (subscriber.timer !== null) return;
    subscriber.timer = window.setTimeout(() => {
      subscriber.timer = null;
      subscriber.callback();
    }, subscriber.delayMs);
  });
}

/** Returns an unsubscribe function that also cancels a pending call. */
export function subscribePageChanges(callback: () => void, delayMs: number): () => void {
  const subscriber: Subscriber = { callback, delayMs, timer: null };
  subscribers.add(subscriber);
  if (!observer) {
    observer = new MutationObserver(notify);
    observer.observe(document.body, { childList: true, subtree: true });
  }

  return () => {
    subscribers.delete(subscriber);
    if (subscriber.timer !== null) window.clearTimeout(subscriber.timer);
    if (subscribers.size === 0) {
      observer?.disconnect();
      observer = null;
    }
  };
}
