import { storageLocalGet, storageLocalSet, webext } from '../../shared/webext';
import { getConversationId } from '../dom/anchors';
import { onSpaNavigation } from '../dom/spaNavigation';

const STYLE_ID = 'gp-response-fold-style';
const FEATURE_ENABLED_KEY = 'gp_feature_response_folding_enabled';
const FEATURE_TRIPPED_KEY = 'gp_feature_response_folding_tripped';
const FOLDS_KEY = 'gp_gemini_response_folds_v1';

const ROOT_CLASS = 'gp-rf-root';
const COLLAPSED_CLASS = 'gp-rf-collapsed';
const BUTTON_CLASS = 'gp-rf-button';
const ROOT_KEY_ATTR = 'data-gp-rf-key';
const BUTTON_BOUND_ATTR = 'data-gp-rf-bound';

const EXCLUDED_ROOT_SELECTOR = '#gemini-projects-host, #gemini-projects-overlay, #gp-overlay-layer, #gp-prompt-picker-root';
const DEFAULT_MIN_TEXT = 140;
const DEFAULT_COLLAPSED_HEIGHT = 220;
const DEFAULT_MAX_REMEMBERED = 1200;
const DEFAULT_ERROR_THRESHOLD = 3;
const PERSIST_DELAY_MS = 180;
const SCAN_DEBOUNCE_MS = 350;
const SETTLE_SCAN_DELAY_MS = 600;
const MAX_SETTLE_ATTEMPTS = 6;
/** Safety stop: more automatic state changes than this per response means a loop. */
const MAX_STATE_CHANGES = 5;
const STATE_CHANGE_WINDOW_MS = 10_000;

const RESPONSE_ROOT_SELECTORS = [
  'main model-response',
  'main [data-message-author-role="assistant"]',
  'main [data-message-author-role="model"]',
  'main [data-test-id*="model-response"]',
  'main [data-testid*="model-response"]',
  'main [class*="model-response"]',
  'main [class*="assistant-response"]'
];

const RESPONSE_CONTENT_SELECTORS = [
  '.markdown',
  '[class*="markdown"]',
  '[data-test-id*="content"]',
  '[data-testid*="content"]',
  '[class*="response-content"]',
  '[class*="message-content"]',
  'article'
];

const USER_ROOT_SELECTORS = [
  'user-query',
  '[data-message-author-role="user"]',
  '[class*="user-query"]',
  '[class*="user-message"]'
];

type FoldMap = Record<string, 1>;

interface ResponseFoldingOptions {
  minTextLength?: number;
  collapsedHeight?: number;
  maxRemembered?: number;
  errorThreshold?: number;
}

interface ResponseCandidate {
  root: HTMLElement;
  content: HTMLElement;
  key: string;
  isEphemeral: boolean;
}

interface RuntimeState {
  minTextLength: number;
  collapsedHeight: number;
  maxRemembered: number;
  errorThreshold: number;
  foldState: Set<string>;
  observedRoots: Set<HTMLElement>;
  contentByRoot: WeakMap<HTMLElement, HTMLElement>;
  lastLengthByRoot: WeakMap<HTMLElement, number>;
  ephemeralKeyByRoot: WeakMap<HTMLElement, string>;
  ephemeralFoldedRoots: WeakSet<HTMLElement>;
  nextEphemeralId: number;
  historyByRoot: WeakMap<HTMLElement, { state: string; changes: number[] }>;
  currentConversationId: string | null;
  pendingAddedKeys: Set<string>;
  pendingRemovedKeys: Set<string>;
  storageListenerAttached: boolean;
  observer: MutationObserver | null;
  observedTarget: HTMLElement | null;
  scanTimerId: number | null;
  settleTimerId: number | null;
  settleAttempts: number;
  persistTimerId: number | null;
  unsubscribeSpa: (() => void) | null;
  initialized: boolean;
  tripped: boolean;
  consecutiveErrors: number;
}

const runtime: RuntimeState = {
  minTextLength: DEFAULT_MIN_TEXT,
  collapsedHeight: DEFAULT_COLLAPSED_HEIGHT,
  maxRemembered: DEFAULT_MAX_REMEMBERED,
  errorThreshold: DEFAULT_ERROR_THRESHOLD,
  foldState: new Set<string>(),
  observedRoots: new Set<HTMLElement>(),
  contentByRoot: new WeakMap<HTMLElement, HTMLElement>(),
  lastLengthByRoot: new WeakMap<HTMLElement, number>(),
  ephemeralKeyByRoot: new WeakMap<HTMLElement, string>(),
  ephemeralFoldedRoots: new WeakSet<HTMLElement>(),
  nextEphemeralId: 1,
  historyByRoot: new WeakMap<HTMLElement, { state: string; changes: number[] }>(),
  currentConversationId: null,
  pendingAddedKeys: new Set<string>(),
  pendingRemovedKeys: new Set<string>(),
  storageListenerAttached: false,
  observer: null,
  observedTarget: null,
  scanTimerId: null,
  settleTimerId: null,
  settleAttempts: 0,
  persistTimerId: null,
  unsubscribeSpa: null,
  initialized: false,
  tripped: false,
  consecutiveErrors: 0
};

export function initGeminiResponseFolding(options: ResponseFoldingOptions = {}): void {
  if (runtime.initialized || runtime.tripped) {
    return;
  }
  runtime.initialized = true;

  if (typeof options.minTextLength === 'number') runtime.minTextLength = options.minTextLength;
  if (typeof options.collapsedHeight === 'number') runtime.collapsedHeight = options.collapsedHeight;
  if (typeof options.maxRemembered === 'number') runtime.maxRemembered = options.maxRemembered;
  if (typeof options.errorThreshold === 'number') runtime.errorThreshold = options.errorThreshold;

  void guardedAsync('bootstrap', async () => {
    const gate = await readFeatureGate();
    if (!gate.enabled || gate.tripped) {
      return;
    }
    ensureStyles();
    await loadFoldState();
    startObservers();
    scheduleScan();
  });
}

async function readFeatureGate(): Promise<{ enabled: boolean; tripped: boolean }> {
  try {
    const result = await storageLocalGet<Record<string, unknown>>([FEATURE_ENABLED_KEY, FEATURE_TRIPPED_KEY]);
    const enabled = result?.[FEATURE_ENABLED_KEY] !== false;
    const tripped = result?.[FEATURE_TRIPPED_KEY] === true;
    return { enabled, tripped };
  } catch {
    return { enabled: true, tripped: false };
  }
}

function attachObserverTarget(): void {
  const main = document.querySelector<HTMLElement>('main, [role="main"]');
  const target = main && !isExcluded(main) ? main : document.body;
  if (runtime.observer && runtime.observedTarget === target && target.isConnected) {
    return;
  }
  runtime.observer?.disconnect();
  runtime.observer = new MutationObserver((mutations) => {
    if (mutations.every(isOwnMutation)) return;
    clearSettleTimer(true);
    scheduleScan();
  });
  runtime.observedTarget = target;
  runtime.observer.observe(target, { childList: true, subtree: true });
}

function isOwnButton(node: Node): boolean {
  const element = node instanceof Element ? node : node.parentElement;
  return Boolean(element?.closest(`.${BUTTON_CLASS}`));
}

/** True for changes caused by adding, removing or relabelling our toggle button. */
function isOwnMutation(mutation: MutationRecord): boolean {
  if (isOwnButton(mutation.target)) return true;
  return [...mutation.addedNodes, ...mutation.removedNodes].every(isOwnButton);
}

function startObservers(): void {
  if (runtime.observer) {
    attachObserverTarget();
    return;
  }

  runtime.currentConversationId = getConversationId(window.location.href);
  attachObserverTarget();

  if (!runtime.storageListenerAttached) {
    runtime.storageListenerAttached = true;
    webext.storage?.onChanged?.addListener((changes: Record<string, { newValue?: unknown }>, areaName: string) => {
      if (areaName !== 'local' || !changes?.[FOLDS_KEY] || runtime.tripped) {
        return;
      }
      const nextRaw = changes[FOLDS_KEY]?.newValue;
      if (nextRaw && typeof nextRaw === 'object') {
        const keys = Object.keys(nextRaw as Record<string, unknown>).filter(Boolean);
        runtime.foldState = new Set<string>(keys);
        trimFoldState();
      } else {
        runtime.foldState = new Set<string>();
      }
      scheduleScan();
    });
  }

  window.addEventListener('resize', onPassiveSignal, { passive: true });
  runtime.unsubscribeSpa = onSpaNavigation((href) => {
    clearSettleTimer(true);
    const nextConversationId = getConversationId(href);
    if (nextConversationId !== runtime.currentConversationId) {
      const wasHome = runtime.currentConversationId === null;
      runtime.currentConversationId = nextConversationId;
      if (!wasHome) {
        // Clear outgoing conversation's UI and ephemeral state immediately so
        // outgoing nodes are never stamped with the incoming conversation ID.
        removeInjectedUi();
        runtime.ephemeralFoldedRoots = new WeakSet<HTMLElement>();
      }
      runtime.lastLengthByRoot = new WeakMap<HTMLElement, number>();
      runtime.ephemeralKeyByRoot = new WeakMap<HTMLElement, string>();
    }
    attachObserverTarget();
    scheduleScan();
  });
}

function onPassiveSignal(): void {
  scheduleScan();
}

function scheduleScan(): void {
  if (runtime.tripped) {
    return;
  }
  if (runtime.scanTimerId !== null) {
    window.clearTimeout(runtime.scanTimerId);
  }

  runtime.scanTimerId = window.setTimeout(() => {
    runtime.scanTimerId = null;
    attachObserverTarget();
    void guardedAsync('scan', async () => {
      renderResponseFolding();
      runtime.consecutiveErrors = 0;
    });
  }, SCAN_DEBOUNCE_MS);
}

function renderResponseFolding(): void {
  const candidates = collectCandidates();
  disambiguateKeys(candidates);
  const seenRoots = new Set<HTMLElement>();

  for (const candidate of candidates) {
    seenRoots.add(candidate.root);
    runtime.observedRoots.add(candidate.root);
    runtime.contentByRoot.set(candidate.root, candidate.content);
    candidate.root.setAttribute(ROOT_KEY_ATTR, candidate.key);

    if (!isFoldable(candidate.content)) {
      clearRootUi(candidate.root);
      if (!noteState(candidate.root, 'none')) return;
      continue;
    }

    candidate.root.classList.add(ROOT_CLASS);
    const button = ensureToggleButton(candidate.root);
    let collapsed: boolean;
    if (candidate.isEphemeral) {
      collapsed = runtime.ephemeralFoldedRoots.has(candidate.root);
    } else {
      if (runtime.ephemeralFoldedRoots.has(candidate.root)) {
        runtime.ephemeralFoldedRoots.delete(candidate.root);
        if (getConversationId(window.location.href)) {
          rememberFoldedKey(candidate.key);
          runtime.pendingAddedKeys.add(candidate.key);
          runtime.pendingRemovedKeys.delete(candidate.key);
          schedulePersist();
        }
      }
      collapsed = runtime.foldState.has(candidate.key);
    }
    applyCollapsedState(candidate.content, button, collapsed);
    if (!noteState(candidate.root, collapsed ? 'folded' : 'open')) return;
  }

  for (const root of Array.from(runtime.observedRoots)) {
    if (!seenRoots.has(root)) {
      clearRootUi(root);
      runtime.observedRoots.delete(root);
      runtime.contentByRoot.delete(root);
    }
  }

  const hasEphemeral = candidates.some((candidate) => candidate.isEphemeral);
  const conversationId = getConversationId(window.location.href);
  if (hasEphemeral && conversationId && runtime.settleAttempts < MAX_SETTLE_ATTEMPTS) {
    if (runtime.settleTimerId === null) {
      runtime.settleTimerId = window.setTimeout(() => {
        runtime.settleTimerId = null;
        if (runtime.tripped) return;
        runtime.settleAttempts += 1;
        void guardedAsync('settle-scan', async () => {
          renderResponseFolding();
          runtime.consecutiveErrors = 0;
        });
      }, SETTLE_SCAN_DELAY_MS);
    }
  } else {
    clearSettleTimer(!hasEphemeral);
  }
}

/** Returns false when folding had to stop because a response keeps flipping. */
function noteState(root: HTMLElement, state: 'none' | 'open' | 'folded'): boolean {
  const history = runtime.historyByRoot.get(root);
  if (!history) {
    runtime.historyByRoot.set(root, { state, changes: [] });
    return true;
  }
  if (history.state === state) return true;

  const now = Date.now();
  history.state = state;
  history.changes = history.changes.filter((time) => now - time < STATE_CHANGE_WINDOW_MS);
  history.changes.push(now);
  if (history.changes.length <= MAX_STATE_CHANGES) return true;

  // Stops folding for this page only; the persisted feature flag stays untouched.
  runtime.tripped = true;
  stopRuntime();
  removeInjectedUi();
  removeStyle();
  // eslint-disable-next-line no-console
  console.warn('[gp-response-folding] stopped on this page: a response kept changing state');
  return false;
}

/** Two responses below one shared ancestor id would otherwise fold together. */
function disambiguateKeys(candidates: ResponseCandidate[]): void {
  const inDocumentOrder = [...candidates].sort((a, b) =>
    a.root.compareDocumentPosition(b.root) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1
  );
  const counts = new Map<string, number>();
  for (const candidate of inDocumentOrder) {
    const position = (counts.get(candidate.key) ?? 0) + 1;
    counts.set(candidate.key, position);
    // The first keeps the plain key, so folds saved earlier stay valid.
    if (position > 1) candidate.key = `${candidate.key}#${position}`;
  }
}

function clearSettleTimer(resetAttempts = false): void {
  if (runtime.settleTimerId !== null) {
    window.clearTimeout(runtime.settleTimerId);
    runtime.settleTimerId = null;
  }
  if (resetAttempts) {
    runtime.settleAttempts = 0;
  }
}

function collectCandidates(): ResponseCandidate[] {
  const main = document.querySelector<HTMLElement>('main, [role="main"]');
  if (!main || isExcluded(main)) {
    return [];
  }

  const rootSet = new Set<HTMLElement>();
  for (const selector of RESPONSE_ROOT_SELECTORS) {
    main.querySelectorAll<HTMLElement>(selector).forEach((node) => rootSet.add(node));
  }

  const candidates: ResponseCandidate[] = [];
  for (const root of rootSet) {
    // Gemini's current response DOM matches both the outer <model-response>
    // and nested content nodes whose class names also contain "model-response".
    // Keep the outermost candidate so one response receives one toggle button.
    let hasAncestorRoot = false;
    let ancestor = root.parentElement;
    while (ancestor && ancestor !== main) {
      if (rootSet.has(ancestor)) {
        hasAncestorRoot = true;
        break;
      }
      ancestor = ancestor.parentElement;
    }
    if (hasAncestorRoot) {
      continue;
    }
    if (!isUsableNode(root)) {
      continue;
    }
    if (isUserContent(root)) {
      continue;
    }

    const content = pickBestContentNode(root);
    if (!content) {
      continue;
    }

    const conversationId = getConversationId(window.location.href);
    const stableById = findStableId(root) || findStableId(content);
    if (stableById && conversationId) {
      candidates.push({
        root,
        content,
        key: `${conversationId}::id:${stableById}`,
        isEphemeral: false
      });
      continue;
    }

    const textLen = responseText(content).length;
    const prevLen = runtime.lastLengthByRoot.get(root);
    runtime.lastLengthByRoot.set(root, textLen);

    const streaming = prevLen === undefined || prevLen !== textLen || isGeminiStreaming(root);
    if (streaming || !conversationId) {
      let ephemeralKey = runtime.ephemeralKeyByRoot.get(root);
      if (!ephemeralKey) {
        ephemeralKey = `ephemeral:${runtime.nextEphemeralId}`;
        runtime.nextEphemeralId += 1;
        runtime.ephemeralKeyByRoot.set(root, ephemeralKey);
      }
      candidates.push({
        root,
        content,
        key: ephemeralKey,
        isEphemeral: true
      });
      continue;
    }

    const stableKey = deriveStableResponseKey(root, content);
    if (!stableKey) {
      continue;
    }

    candidates.push({
      root,
      content,
      key: `${conversationId}::${stableKey}`,
      isEphemeral: false
    });
  }

  return candidates;
}

function pickBestContentNode(root: HTMLElement): HTMLElement | null {
  const candidates = new Set<HTMLElement>();
  candidates.add(root);

  for (const selector of RESPONSE_CONTENT_SELECTORS) {
    root.querySelectorAll<HTMLElement>(selector).forEach((node) => candidates.add(node));
  }

  let bestNode: HTMLElement | null = null;
  let bestScore = 0;

  for (const node of candidates) {
    if (!isUsableNode(node) || isUserContent(node)) {
      continue;
    }
    if (node.querySelector('textarea, input, [contenteditable="true"]')) {
      continue;
    }

    const text = responseText(node);
    const score = text.length;
    if (score < runtime.minTextLength) {
      continue;
    }
    if (score > bestScore) {
      bestScore = score;
      bestNode = node;
    }
  }

  return bestNode;
}

function isFoldable(content: HTMLElement): boolean {
  const textLen = responseText(content).length;
  if (textLen < runtime.minTextLength) {
    return false;
  }

  const fullHeight = content.scrollHeight;
  const visibleHeight = Math.max(content.clientHeight, Math.round(content.getBoundingClientRect().height));
  if (fullHeight <= 0 || visibleHeight <= 0) {
    return textLen > runtime.minTextLength * 2;
  }
  return fullHeight > runtime.collapsedHeight + 20 || fullHeight - visibleHeight > 20;
}

function ensureToggleButton(root: HTMLElement): HTMLButtonElement {
  let button = root.querySelector<HTMLButtonElement>(`:scope > .${BUTTON_CLASS}`);
  if (!button) {
    button = document.createElement('button');
    button.type = 'button';
    button.className = BUTTON_CLASS;
    root.appendChild(button);
  }

  if (!button.hasAttribute(BUTTON_BOUND_ATTR)) {
    button.setAttribute(BUTTON_BOUND_ATTR, '1');
    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      void guardedAsync('toggle', async () => {
        const key = root.getAttribute(ROOT_KEY_ATTR);
        const content = runtime.contentByRoot.get(root);
        if (!key || !content) {
          return;
        }

        const nextCollapsed = !content.classList.contains(COLLAPSED_CLASS);
        // A click is not a loop: restart the safety count for this response.
        runtime.historyByRoot.set(root, { state: nextCollapsed ? 'folded' : 'open', changes: [] });
        if (key.startsWith('ephemeral:') || !getConversationId(window.location.href)) {
          if (nextCollapsed) {
            runtime.ephemeralFoldedRoots.add(root);
          } else {
            runtime.ephemeralFoldedRoots.delete(root);
          }
          applyCollapsedState(content, button as HTMLButtonElement, nextCollapsed);
          return;
        }

        if (nextCollapsed) {
          rememberFoldedKey(key);
          runtime.pendingAddedKeys.add(key);
          runtime.pendingRemovedKeys.delete(key);
        } else {
          runtime.foldState.delete(key);
          runtime.pendingRemovedKeys.add(key);
          runtime.pendingAddedKeys.delete(key);
        }
        applyCollapsedState(content, button as HTMLButtonElement, nextCollapsed);
        schedulePersist();
      });
    });
  }

  return button;
}

function applyCollapsedState(content: HTMLElement, button: HTMLButtonElement, collapsed: boolean): void {
  const labels = getLabels();
  if (collapsed) {
    content.classList.add(COLLAPSED_CLASS);
    // 相同的 textContent 赋值也会产生 childList 变更，触发下一帧重复扫描。
    if (button.textContent !== '+') button.textContent = '+';
    button.title = labels.expand;
    button.setAttribute('aria-label', labels.expand);
    button.setAttribute('aria-expanded', 'false');
  } else {
    content.classList.remove(COLLAPSED_CLASS);
    if (button.textContent !== '-') button.textContent = '-';
    button.title = labels.collapse;
    button.setAttribute('aria-label', labels.collapse);
    button.setAttribute('aria-expanded', 'true');
  }
}

function clearRootUi(root: HTMLElement): void {
  root.classList.remove(ROOT_CLASS);

  const content = runtime.contentByRoot.get(root);
  if (content) {
    content.classList.remove(COLLAPSED_CLASS);
  }

  const button = root.querySelector<HTMLButtonElement>(`:scope > .${BUTTON_CLASS}`);
  if (button) {
    button.remove();
  }
}

function deriveStableResponseKey(root: HTMLElement, content: HTMLElement): string | null {
  const stableById = findStableId(root) || findStableId(content);
  if (stableById) {
    return `id:${stableById}`;
  }

  const normalized = responseText(content);
  if (normalized.length < runtime.minTextLength) {
    return null;
  }

  const head = normalized.slice(0, 320);
  const tail = normalized.slice(-320);
  return `hash:${fnv1a(`${head}|${normalized.length}|${tail}`)}`;
}

function findStableId(start: HTMLElement): string | null {
  let current: HTMLElement | null = start;
  const attrCandidates = ['data-message-id', 'data-response-id', 'data-turn-id', 'data-id', 'id'];

  for (let i = 0; i < 5 && current; i += 1) {
    for (const attr of attrCandidates) {
      const value = current.getAttribute(attr);
      if (looksStableId(value)) {
        return value as string;
      }
    }

    for (const [key, value] of Object.entries(current.dataset || {})) {
      if (!value) continue;
      const lower = key.toLowerCase();
      if ((lower.includes('message') || lower.includes('response') || lower.includes('turn')) && looksStableId(value)) {
        return value;
      }
    }

    current = current.parentElement;
  }
  return null;
}

function looksStableId(value: string | null): boolean {
  if (!value) return false;
  return value.length >= 6 && !/\s/.test(value);
}

function isGeminiStreaming(root: HTMLElement): boolean {
  if (root.getAttribute('aria-busy') === 'true' || root.querySelector('[aria-busy="true"]')) {
    return true;
  }
  const main = root.closest('main, [role="main"]') || document;
  return Boolean(
    main.querySelector(
      'button[aria-label*="Stop" i], button[data-test-id*="stop"], mat-icon[fonticon="stop"]'
    )
  );
}

function isUsableNode(node: HTMLElement): boolean {
  if (!node.isConnected) return false;
  if (!node.closest('main, [role="main"]')) return false;
  if (isExcluded(node)) return false;
  return true;
}

function isExcluded(node: HTMLElement): boolean {
  return !!node.closest(`${EXCLUDED_ROOT_SELECTOR}, nav, aside`);
}

function isUserContent(node: HTMLElement): boolean {
  return USER_ROOT_SELECTORS.some((selector) => !!node.closest(selector));
}

function trimFoldState(): void {
  while (runtime.foldState.size > runtime.maxRemembered) {
    const oldest = runtime.foldState.values().next().value as string | undefined;
    if (!oldest) break;
    runtime.foldState.delete(oldest);
  }
}

function rememberFoldedKey(key: string): void {
  if (runtime.foldState.has(key)) {
    runtime.foldState.delete(key);
  }
  runtime.foldState.add(key);
  trimFoldState();
}

async function loadFoldState(): Promise<void> {
  try {
    const result = await storageLocalGet<Record<string, unknown>>(FOLDS_KEY);
    const raw = result?.[FOLDS_KEY];
    if (!raw || typeof raw !== 'object') {
      runtime.foldState = new Set<string>();
      return;
    }

    const keys = Object.keys(raw as Record<string, unknown>).filter(Boolean);
    runtime.foldState = new Set<string>(keys);
    trimFoldState();
  } catch {
    runtime.foldState = new Set<string>();
  }
}

function schedulePersist(): void {
  if (runtime.persistTimerId !== null) {
    window.clearTimeout(runtime.persistTimerId);
  }
  runtime.persistTimerId = window.setTimeout(() => {
    runtime.persistTimerId = null;
    void guardedAsync('persist', async () => {
      const added = Array.from(runtime.pendingAddedKeys);
      const removed = Array.from(runtime.pendingRemovedKeys);
      runtime.pendingAddedKeys.clear();
      runtime.pendingRemovedKeys.clear();

      const result = await storageLocalGet<Record<string, unknown>>(FOLDS_KEY);
      const latestRaw = result?.[FOLDS_KEY];
      const merged = new Set<string>(
        latestRaw && typeof latestRaw === 'object'
          ? Object.keys(latestRaw as Record<string, unknown>).filter(Boolean)
          : []
      );
      for (const key of removed) merged.delete(key);
      for (const key of added) {
        if (merged.has(key)) merged.delete(key);
        merged.add(key);
      }
      while (merged.size > runtime.maxRemembered) {
        const oldest = merged.values().next().value as string | undefined;
        if (!oldest) break;
        merged.delete(oldest);
      }
      runtime.foldState = merged;

      const payload: FoldMap = {};
      merged.forEach((key) => {
        payload[key] = 1;
      });
      await storageLocalSet({ [FOLDS_KEY]: payload });
    });
  }, PERSIST_DELAY_MS);
}

async function guardedAsync(stage: string, fn: () => Promise<void>): Promise<void> {
  if (runtime.tripped) {
    return;
  }
  try {
    await fn();
  } catch (error) {
    runtime.consecutiveErrors += 1;
    // eslint-disable-next-line no-console
    console.warn(`[gp-response-folding] ${stage} failed`, error);
    if (runtime.consecutiveErrors >= runtime.errorThreshold) {
      await tripCircuit(stage, error);
    }
  }
}

async function tripCircuit(stage: string, error: unknown): Promise<void> {
  if (runtime.tripped) {
    return;
  }

  runtime.tripped = true;
  stopRuntime();
  removeInjectedUi();
  removeStyle();

  try {
    await storageLocalSet({ [FEATURE_TRIPPED_KEY]: true });
  } catch {
    // Ignore storage errors while tripping.
  }

  // eslint-disable-next-line no-console
  console.error(`[gp-response-folding] circuit tripped at ${stage}`, error);
}

function stopRuntime(): void {
  if (runtime.observer) {
    runtime.observer.disconnect();
    runtime.observer = null;
  }
  runtime.observedTarget = null;

  if (runtime.scanTimerId !== null) {
    window.clearTimeout(runtime.scanTimerId);
    runtime.scanTimerId = null;
  }

  clearSettleTimer(true);

  if (runtime.persistTimerId !== null) {
    window.clearTimeout(runtime.persistTimerId);
    runtime.persistTimerId = null;
  }

  window.removeEventListener('resize', onPassiveSignal);
  runtime.unsubscribeSpa?.();
  runtime.unsubscribeSpa = null;
}

function removeInjectedUi(): void {
  for (const root of Array.from(runtime.observedRoots)) {
    clearRootUi(root);
  }
  runtime.observedRoots.clear();
  runtime.contentByRoot = new WeakMap<HTMLElement, HTMLElement>();
  runtime.historyByRoot = new WeakMap<HTMLElement, { state: string; changes: number[] }>();
}

/** A response's own text, without the toggle button we append to it. */
function responseText(content: HTMLElement): string {
  let text = '';
  for (const node of content.childNodes) {
    if (node.nodeType === Node.TEXT_NODE) {
      text += node.textContent;
    } else if (node instanceof Element && !node.classList.contains(BUTTON_CLASS)) {
      text += node.textContent;
    }
  }
  return normalizeText(text);
}

function normalizeText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function fnv1a(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16);
}

function getLabels(): { collapse: string; expand: string } {
  const lang = (document.documentElement.lang || navigator.language || '').toLowerCase();
  if (lang.startsWith('zh')) {
    return {
      collapse: '\u6298\u53e0\u56de\u590d',
      expand: '\u5c55\u5f00\u56de\u590d'
    };
  }

  return {
    collapse: 'Collapse response',
    expand: 'Expand response'
  };
}

function ensureStyles(): void {
  if (document.getElementById(STYLE_ID)) {
    return;
  }

  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `
    .${ROOT_CLASS} {
      position: relative !important;
    }

    .${COLLAPSED_CLASS} {
      max-height: ${runtime.collapsedHeight}px !important;
      overflow: hidden !important;
      mask-image: linear-gradient(to bottom, black 68%, transparent 100%);
      -webkit-mask-image: linear-gradient(to bottom, black 68%, transparent 100%);
    }

    .${BUTTON_CLASS} {
      position: absolute;
      top: 8px;
      right: 8px;
      width: 22px;
      height: 22px;
      border-radius: 999px;
      border: 1px solid rgba(60, 64, 67, 0.24);
      background: rgba(255, 255, 255, 0.92);
      color: rgba(32, 33, 36, 0.9);
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 12px;
      line-height: 1;
      z-index: 3;
      transition: background .16s ease, box-shadow .16s ease;
    }

    .${BUTTON_CLASS}:hover {
      background: rgba(255, 255, 255, 1);
      box-shadow: 0 2px 7px rgba(0, 0, 0, 0.18);
    }

    @media (prefers-color-scheme: dark) {
      .${BUTTON_CLASS} {
        border-color: rgba(232, 234, 237, 0.2);
        background: rgba(32, 33, 36, 0.92);
        color: rgba(232, 234, 237, 0.9);
      }

      .${BUTTON_CLASS}:hover {
        background: rgba(32, 33, 36, 1);
        box-shadow: 0 2px 7px rgba(0, 0, 0, 0.42);
      }
    }
  `;
  document.head.appendChild(style);
}

function removeStyle(): void {
  const style = document.getElementById(STYLE_ID);
  if (style) {
    style.remove();
  }
}
