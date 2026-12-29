
const PROMPT_BTN_ATTR = 'data-gp-prompt-btn';
const PROMPT_BTN_ID = 'gp-prompt-btn';
const INSTR_BTN_ATTR = 'data-gp-instructions-btn';
const INSTR_BTN_ID = 'gp-instructions-btn';
const TOOL_HINTS = ['tools', '\u5de5\u5177', 'werkzeug'];
const UPLOAD_HINTS = [
    'upload',
    'add files',
    'add file',
    '\u9644\u4ef6',
    '\u4e0a\u4f20',
    '\u6587\u4ef6',
    'hochladen',
    'datei'
];
const MIC_HINTS = ['mic', 'microphone', '\u9ea6\u514b\u98ce', 'mikrofon'];
const SPEED_HINTS = ['fast', 'quick', '\u5feb\u901f', 'schnell'];
const THINKING_HINTS = ['thinking', 'reasoning', '\u601d\u8003', '\u63a8\u7406', 'denken', 'denkt'];

const PROMPT_ICON_SVG = `
<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d="M21 15a4 4 0 0 1-4 4H8l-5 3V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4z"/>
  <path d="M8 8h8"/>
  <path d="M8 12h5"/>
</svg>
`;

const INSTRUCTIONS_ICON_SVG = `
<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z"/>
  <path d="M14 3v5h5"/>
  <path d="M12 11v6"/>
  <path d="M9 14h6"/>
</svg>
`;

let unsubscribePage: (() => void) | null = null;
let currentButton: HTMLElement | null = null;
let currentInstructionsButton: HTMLElement | null = null;
let currentComposerRoot: HTMLElement | null = null;
let onClickHandler: (() => void) | null = null;
let onInstructionsClick: (() => void) | null = null;
let instructionsButtonVisible = false;

const INJECT_DEBOUNCE_MS = 250;
const MAX_RETRY_DELAY_MS = 5_000;

/** Wait before the next search, while no place for the button was found. */
let retryDelayMs = 0;
let nextAttemptAt = 0;
let retryTimer: number | null = null;
let searchedComposer: HTMLElement | null = null;

/**
 * Registers the click handler for the optional "Add project instructions"
 * toolbar button and its initial visibility. Both may change later via
 * `setInstructionsButtonVisible`.
 */
export function configureInstructionsButton(onClick: () => void): void {
    onInstructionsClick = onClick;
}

/** Shows or hides the "Add project instructions" toolbar button. */
export function setInstructionsButtonVisible(visible: boolean): void {
    instructionsButtonVisible = visible;
    if (currentInstructionsButton) {
        currentInstructionsButton.style.setProperty(
            'display',
            visible ? 'flex' : 'none',
            'important'
        );
    }
}

function log(...args: any[]) {
    // eslint-disable-next-line no-console
    console.log('[GP Prompts]', ...args);
}

function normalize(value: string | null | undefined): string {
    return (value || '').trim().toLowerCase();
}

function isVisibleElement(el: HTMLElement | null): el is HTMLElement {
    if (!el) return false;
    if (!document.body.contains(el)) return false;
    if (el.hasAttribute(PROMPT_BTN_ATTR)) return false;
    if (el.hasAttribute(INSTR_BTN_ATTR)) return false;
    if (el.closest('#gp-prompt-picker-root')) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.pointerEvents === 'none') return false;
    const rect = el.getBoundingClientRect();
    return rect.width >= 18 && rect.height >= 18;
}

function elementLabel(el: Element): string {
    return normalize(
        (el.getAttribute('aria-label') || '') +
        ' ' +
        (el.getAttribute('title') || '') +
        ' ' +
        ((el.textContent || '').replace(/\s+/g, ' '))
    );
}

function containsAnyHint(text: string, hints: string[]): boolean {
    return hints.some((hint) => text.includes(normalize(hint)));
}

function elementVisibleText(el: Element): string {
    return normalize((el.textContent || '').replace(/\s+/g, ' '));
}

function isButtonLikeElement(el: HTMLElement): boolean {
    return el.tagName.toLowerCase() === 'button' || el.getAttribute('role') === 'button';
}

function isOversizedAnchor(el: HTMLElement): boolean {
    const rect = el.getBoundingClientRect();
    return rect.width > 320 || rect.height > 96;
}

function hasToolHint(el: HTMLElement): boolean {
    return containsAnyHint(elementLabel(el), TOOL_HINTS);
}

function hasUploadHint(el: HTMLElement): boolean {
    return containsAnyHint(elementLabel(el), UPLOAD_HINTS);
}

function isIgnoredControl(el: HTMLElement): boolean {
    if (el.closest('gem-segmented-button, gem-segmented-button-group, [role="tablist"]')) return true;
    const label = elementLabel(el);
    const text = elementVisibleText(el);
    const nodeType = normalize(el.getAttribute('data-node-type'));
    const tag = normalize(el.tagName);
    if (['chat', 'task', '聊天', '任务', 'aufgabe'].includes(text)) return true;
    if (containsAnyHint(label, MIC_HINTS) || containsAnyHint(text, MIC_HINTS)) return true;
    if (containsAnyHint(label, SPEED_HINTS) || containsAnyHint(text, SPEED_HINTS)) return true;
    if (containsAnyHint(label, THINKING_HINTS) || containsAnyHint(text, THINKING_HINTS)) return true;
    if (nodeType.includes('speech_dictation_mic')) return true;
    if (tag === 'speech-dictation-mic-button') return true;
    if (el.closest('speech-dictation-mic-button')) return true;
    return false;
}

function collectNearComposerControls(composer: HTMLElement, root: ParentNode = document): HTMLElement[] {
    const selectors = 'button, [role="button"], [mat-icon-button], [mat-button]';
    const raw = Array.from(root.querySelectorAll<HTMLElement>(selectors));
    const normalized = raw
        .map((el) => {
            const interactive = el.closest<HTMLElement>('button, [role="button"], [mat-icon-button], [mat-button]');
            return interactive || el;
        })
        .filter(
            (el) =>
                isVisibleElement(el) &&
                !isOversizedAnchor(el) &&
                !isInSidebar(el) &&
                isNearComposer(el, composer) &&
                isLikelyComposerToolbarButton(el, composer) &&
                !isIgnoredControl(el)
        );
    return uniqueElements(normalized);
}

function uniqueElements(elements: HTMLElement[]): HTMLElement[] {
    const seen = new Set<HTMLElement>();
    const out: HTMLElement[] = [];
    for (const el of elements) {
        if (!seen.has(el)) {
            seen.add(el);
            out.push(el);
        }
    }
    return out;
}

function findComposer(): HTMLElement | null {
    const selectors = [
        'rich-textarea [contenteditable="true"]',
        'div[contenteditable="true"][role="textbox"]',
        'textarea'
    ];
    for (const selector of selectors) {
        const candidate = document.querySelector(selector) as HTMLElement | null;
        if (isVisibleElement(candidate)) {
            return candidate;
        }
    }
    return null;
}

function findComposerRoot(composer: HTMLElement): HTMLElement {
    return (
        composer.closest<HTMLElement>('input-area-v2, [data-node-type="input-area"], .input-area') ||
        composer.parentElement ||
        composer
    );
}

function isInSidebar(el: Element): boolean {
    return !!el.closest('nav, aside, [role="navigation"], [role="complementary"]');
}

function rectDistance(a: DOMRect, b: DOMRect): { x: number; y: number } {
    const x = a.left > b.right ? a.left - b.right : b.left > a.right ? b.left - a.right : 0;
    const y = a.top > b.bottom ? a.top - b.bottom : b.top > a.bottom ? b.top - a.bottom : 0;
    return { x, y };
}

function isNearComposer(anchor: HTMLElement, composer: HTMLElement): boolean {
    const ar = anchor.getBoundingClientRect();
    const cr = composer.getBoundingClientRect();
    const d = rectDistance(ar, cr);

    // Toolbar buttons should be visually near the composer area.
    // Keep generous bounds for layout variations but reject far-away/sidebar controls.
    return d.y <= 180 && d.x <= 520;
}

function isLikelyComposerToolbarButton(anchor: HTMLElement, composer: HTMLElement): boolean {
    const ar = anchor.getBoundingClientRect();
    const cr = composer.getBoundingClientRect();
    const centerY = ar.top + ar.height / 2;
    const withinHorizontal = ar.right >= cr.left - 40 && ar.left <= cr.right + 40;
    const withinVertical = centerY >= cr.top - 8 && centerY <= cr.bottom + 44;
    const sensibleSize = ar.width <= 320 && ar.height <= 96;
    return withinHorizontal && withinVertical && sensibleSize;
}

function collectComposerControls(composer: HTMLElement): HTMLElement[] {
    const root = findComposerRoot(composer);
    const selectors = 'button, [role="button"], [mat-icon-button], [mat-button]';
    const raw = Array.from(root.querySelectorAll<HTMLElement>(selectors));
    const normalized = raw
        .map((el) => {
            const interactive = el.closest<HTMLElement>('button, [role="button"], [mat-icon-button], [mat-button]');
            return interactive || el;
        })
        .filter(
            (el) =>
                isVisibleElement(el) &&
                !isOversizedAnchor(el) &&
                !isInSidebar(el) &&
                isNearComposer(el, composer) &&
                isLikelyComposerToolbarButton(el, composer) &&
                !isIgnoredControl(el)
        );
    return uniqueElements(normalized);
}

function findToolsAnchorByText(composer: HTMLElement): HTMLElement | undefined {
    // 新版的模式切换与输入工具栏距离很近，先用输入区结构定位上传/工具入口。
    // Structure comes first and works in every interface language.
    const composerRoot = findComposerRoot(composer);
    const toolbarButtons = Array.from(composerRoot.querySelectorAll<HTMLElement>(
        'simplified-input-menu button, .toolbox-drawer-button, .leading-actions-wrapper button'
    )).filter((el) => isVisibleElement(el) && !isIgnoredControl(el));
    // Labels only choose between several structural matches.
    const toolbarTools =
        toolbarButtons.find((el) => hasToolHint(el) || hasUploadHint(el)) ?? toolbarButtons[0];
    if (toolbarTools) return toolbarTools;
    const globalTools = Array.from(document.querySelectorAll<HTMLElement>('button, [role="button"]'))
        .map((el) => el.closest<HTMLElement>('button, [role="button"]') || el)
        .filter(
            (el) =>
                isVisibleElement(el) &&
                !isOversizedAnchor(el) &&
                !isInSidebar(el) &&
                isNearComposer(el, composer) &&
                !isIgnoredControl(el)
        )
        .filter((el) => {
            const label = normalize(el.getAttribute('aria-label'));
            const text = elementVisibleText(el);
            const className = normalize(el.className);
            const hasExactToolSignal =
                hasToolHint(el) ||
                label === 'tools' ||
                label === '\u5de5\u5177' ||
                className.includes('toolbox-drawer-button');
            const hasLooseToolSignal = text === 'tools' || text === '\u5de5\u5177' || /\btools\b/.test(text) || text.includes('\u5de5\u5177');
            return hasExactToolSignal || hasLooseToolSignal;
        });
    if (globalTools.length) {
        const cr = composer.getBoundingClientRect();
        return [...uniqueElements(globalTools)].sort((a, b) => {
            const ar = a.getBoundingClientRect();
            const br = b.getBoundingClientRect();
            const ay = Math.abs((ar.top + ar.height / 2) - (cr.bottom - 22));
            const by = Math.abs((br.top + br.height / 2) - (cr.bottom - 22));
            const ax = Math.abs(ar.left - cr.left);
            const bx = Math.abs(br.left - cr.left);
            const aScore = ay * 2 + ax;
            const bScore = by * 2 + bx;
            return aScore - bScore;
        })[0];
    }

    const root = findComposerRoot(composer);
    const candidates = uniqueElements([
        ...collectNearComposerControls(composer, root),
        ...collectNearComposerControls(composer, document)
    ]).filter((el) => isButtonLikeElement(el));
    const tools = uniqueElements(candidates).filter((el) => {
        const label = normalize(el.getAttribute('aria-label'));
        const text = elementVisibleText(el);
        const className = normalize(el.className);
        const hasExactToolSignal =
            hasToolHint(el) ||
                label === 'tools' ||
            label === '\u5de5\u5177' ||
            className.includes('toolbox-drawer-button');
        const hasLooseToolSignal = text === 'tools' || text === '\u5de5\u5177' || /\btools\b/.test(text) || text.includes('\u5de5\u5177');
        return hasExactToolSignal || hasLooseToolSignal;
    });
    if (!tools.length) return undefined;

    const cr = composer.getBoundingClientRect();
    return [...tools].sort((a, b) => {
        const ar = a.getBoundingClientRect();
        const br = b.getBoundingClientRect();
        const ay = Math.abs((ar.top + ar.height / 2) - (cr.bottom - 22));
        const by = Math.abs((br.top + br.height / 2) - (cr.bottom - 22));
        const ax = Math.abs(ar.left - cr.left);
        const bx = Math.abs(br.left - cr.left);
        const aScore = ay * 2 + ax;
        const bScore = by * 2 + bx;
        return aScore - bScore;
    })[0];
}

function getAnchorScore(anchor: HTMLElement, composer: HTMLElement): number {
    const label = elementLabel(anchor);
    const ar = anchor.getBoundingClientRect();
    const cr = composer.getBoundingClientRect();
    const centerX = ar.left + ar.width / 2;
    const composerMidX = cr.left + cr.width / 2;
    const verticalDistance = Math.abs(ar.top - (cr.bottom - 44));
    const horizontalFromLeft = Math.abs(ar.left - cr.left);

    let score = 0;
    if (containsAnyHint(label, TOOL_HINTS)) score += 300;
    if (containsAnyHint(label, UPLOAD_HINTS)) score += 180;
    if (centerX <= composerMidX) score += 140;
    else score -= 180;

    // Favor anchors near the composer action row and near the left edge.
    score += Math.max(0, 160 - verticalDistance);
    score += Math.max(0, 240 - horizontalFromLeft);
    return score;
}

function pickBestAnchor(candidates: HTMLElement[], composer: HTMLElement): HTMLElement | undefined {
    if (!candidates.length) return undefined;
    return [...candidates]
        .sort((a, b) => getAnchorScore(b, composer) - getAnchorScore(a, composer))[0];
}

function pickLeftSideFallbackAnchor(candidates: HTMLElement[], composer: HTMLElement): HTMLElement | undefined {
    if (!candidates.length) return undefined;
    const cr = composer.getBoundingClientRect();
    const midX = cr.left + cr.width / 2;
    const leftSide = candidates.filter((el) => {
        const ar = el.getBoundingClientRect();
        const centerX = ar.left + ar.width / 2;
        return centerX <= midX + 16;
    });
    if (!leftSide.length) return undefined;
    return [...leftSide].sort((a, b) => {
        const ar = a.getBoundingClientRect();
        const br = b.getBoundingClientRect();
        const aCenterX = ar.left + ar.width / 2;
        const bCenterX = br.left + br.width / 2;
        // In left cluster, prefer the right-most one so inserted button sits near Tools area.
        return bCenterX - aCenterX;
    })[0];
}

function isToolsAnchor(el: HTMLElement): boolean {
    const label = normalize(el.getAttribute('aria-label'));
    const text = elementVisibleText(el);
    const className = normalize(el.className);
    return (
        label === 'tools' ||
        label === '\u5de5\u5177' ||
        text === 'tools' ||
        text === '\u5de5\u5177' ||
        /\btools\b/.test(text) ||
        text.includes('\u5de5\u5177') ||
        className.includes('toolbox-drawer-button')
    );
}

function resolveInsertionTarget(
    composer: HTMLElement,
    anchorButton: HTMLElement
): { container: HTMLElement | null; sibling: HTMLElement } {
    if (isToolsAnchor(anchorButton) || hasToolHint(anchorButton) || hasUploadHint(anchorButton)) {
        const wrapper =
            anchorButton.closest<HTMLElement>('simplified-input-menu') ||
            anchorButton.closest<HTMLElement>('.toolbox-drawer-container, .toolbox-drawer-button-container') ||
            anchorButton.closest<HTMLElement>('gem-icon-button') ||
            anchorButton;
        const container =
            wrapper.parentElement ||
            anchorButton.closest<HTMLElement>('.leading-actions-wrapper') ||
            findComposerRoot(composer);
        return { container, sibling: wrapper };
    }

    return {
        container: anchorButton.parentElement as HTMLElement | null,
        sibling: anchorButton
    };
}

function findAnchorNearComposer(composer: HTMLElement): HTMLElement | undefined {
    const root = findComposerRoot(composer);
    const uniq = uniqueElements([
        ...collectNearComposerControls(composer, root),
        ...collectNearComposerControls(composer, document)
    ]);
    const uniqHinted = uniq.filter((el) => hasToolHint(el) || hasUploadHint(el));
    return pickBestAnchor(uniqHinted, composer) || pickLeftSideFallbackAnchor(uniq, composer);
}

function ensurePromptButtonStyle() {
    if (document.getElementById('gp-prompt-button-style')) return;
    const style = document.createElement('style');
    style.id = 'gp-prompt-button-style';
    // 原生伪类不依赖注入时的主题，也不会因鼠标事件漏发而丢失圆形反馈。
    style.textContent = `
      #gp-prompt-btn, #gp-instructions-btn {
        color: var(--gem-sys-color--on-surface, var(--bard-color-on-surface, inherit)) !important;
        background-color: transparent !important;
        box-shadow: none !important;
        outline: none !important;
        transition: background-color .18s ease, box-shadow .18s ease !important;
      }
      #gp-prompt-btn:hover, #gp-instructions-btn:hover {
        background-color: color-mix(in srgb, currentColor 14%, transparent) !important;
        box-shadow: inset 0 0 0 1px color-mix(in srgb, currentColor 5%, transparent) !important;
      }
      #gp-prompt-btn:active, #gp-instructions-btn:active {
        background-color: color-mix(in srgb, currentColor 20%, transparent) !important;
      }
      #gp-prompt-btn:focus-visible, #gp-instructions-btn:focus-visible {
        background-color: color-mix(in srgb, currentColor 14%, transparent) !important;
        outline: 2px solid currentColor !important;
        outline-offset: 2px !important;
      }
      @media (prefers-reduced-motion: reduce) {
        #gp-prompt-btn, #gp-instructions-btn { transition: none !important; }
      }
    `;
    document.head.appendChild(style);
}

export function injectPromptButton(onClick: () => void) {
    onClickHandler = onClick;
    startObserver();
    tryInject();
}

function startObserver() {
    if (unsubscribePage) return;
    unsubscribePage = subscribePageChanges(tryInject, INJECT_DEBOUNCE_MS);
}

function tryInject() {
    if (
        currentButton?.isConnected &&
        currentComposerRoot?.isConnected &&
        currentComposerRoot.contains(currentButton) &&
        !currentButton.closest('gem-segmented-button, gem-segmented-button-group, [role="tablist"]')
    ) {
        return;
    }

    const composer = findComposer();
    if (!composer) return;
    if (composer !== searchedComposer) {
        searchedComposer = composer;
        retryDelayMs = 0;
        nextAttemptAt = 0;
    }
    const wait = nextAttemptAt - Date.now();
    if (wait > 0) {
        // One late attempt for the change that arrived during the pause.
        retryTimer ??= window.setTimeout(() => {
            retryTimer = null;
            tryInject();
        }, wait);
        return;
    }
    const root = findComposerRoot(composer);
    if (currentButton && document.body.contains(currentButton)) {
        if (root.contains(currentButton) && !currentButton.closest('gem-segmented-button, gem-segmented-button-group, [role="tablist"]')) {
            currentComposerRoot = root;
            return;
        }
        // Gemini 可能保留旧节点但把输入区换走，避免入口留在模式切换或旧输入区中。
        currentButton.remove();
        currentButton = null;
        currentInstructionsButton?.remove();
        currentInstructionsButton = null;
        currentComposerRoot = null;
    }

    const anchorButton = findToolsAnchorByText(composer) || findAnchorNearComposer(composer);
    if (!anchorButton) {
        backOff();
        return;
    }

    const composerRect = composer.getBoundingClientRect();
    const anchorRect = anchorButton.getBoundingClientRect();
    const anchorCenterX = anchorRect.left + anchorRect.width / 2;
    const composerMidX = composerRect.left + composerRect.width / 2;
    if (anchorCenterX > composerMidX + 16) {
        log('Skip right-side anchor for prompt button:', anchorButton);
        backOff();
        return;
    }

    const insertion = resolveInsertionTarget(composer, anchorButton);
    const targetContainer = insertion.container || root;
    if (!targetContainer) return;
    currentComposerRoot = root;
    retryDelayMs = 0;
    nextAttemptAt = 0;

    log('Found anchor:', anchorButton, 'Container:', targetContainer);

    createAndInjectButton(targetContainer, insertion.sibling);
}

function backOff(): void {
    retryDelayMs = Math.min(MAX_RETRY_DELAY_MS, Math.max(INJECT_DEBOUNCE_MS * 2, retryDelayMs * 2));
    nextAttemptAt = Date.now() + retryDelayMs;
}

/** Applies the circular icon-button look shared by both composer buttons. */
function applyCircularIconButtonStyles(btn: HTMLElement, size: number): void {
    const sizePx = `${size}px`;
    btn.style.setProperty('display', 'flex', 'important');
    btn.style.setProperty('align-items', 'center', 'important');
    btn.style.setProperty('justify-content', 'center', 'important');
    btn.style.setProperty('margin', '0', 'important');
    btn.style.setProperty('cursor', 'pointer', 'important');
    btn.style.setProperty('flex', '0 0 auto', 'important');
    btn.style.setProperty('padding', '0', 'important');
    btn.style.setProperty('gap', '0', 'important');
    btn.style.setProperty('width', sizePx, 'important');
    btn.style.setProperty('height', sizePx, 'important');
    btn.style.setProperty('min-width', sizePx, 'important');
    btn.style.setProperty('min-height', sizePx, 'important');
    btn.style.setProperty('max-width', sizePx, 'important');
    btn.style.setProperty('max-height', sizePx, 'important');
    btn.style.setProperty('border-radius', '50%', 'important');
    btn.style.setProperty('border', 'none', 'important');
}

/** Fixed-size icon span; always SVG to avoid ligature text leaking. */
function createComposerIconSvg(svgMarkup: string): HTMLSpanElement {
    const iconSpan = document.createElement('span');
    iconSpan.style.display = 'flex';
    iconSpan.style.alignItems = 'center';
    iconSpan.style.justifyContent = 'center';
    iconSpan.style.width = '20px';
    iconSpan.style.height = '20px';
    iconSpan.style.flex = '0 0 20px';
    iconSpan.innerHTML = svgMarkup.trim();
    const svg = iconSpan.querySelector('svg');
    if (svg) {
        svg.setAttribute('width', '20');
        svg.setAttribute('height', '20');
    }
    return iconSpan;
}

/**
 * Places the optional "Add project instructions" button directly beside the
 * prompt library button in the composer toolbar. It is recreated together
 * with the prompt button so the pair always stays adjacent, even when Gemini
 * rebuilds the input area.
 */
function attachInstructionsButton(
    container: HTMLElement,
    promptButton: HTMLElement,
    iconButtonSize: number
): void {
    // Drop stale instances left over from a previous composer tree.
    document.getElementById(INSTR_BTN_ID)?.remove();
    currentInstructionsButton = null;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = INSTR_BTN_ID;
    btn.setAttribute(INSTR_BTN_ATTR, 'true');
    btn.setAttribute('aria-label', 'Add project instructions');
    btn.setAttribute('title', 'Add project system prompt & notes to the message');
    btn.className = 'gp-prompt-btn';
    applyCircularIconButtonStyles(btn, iconButtonSize);
    ensurePromptButtonStyle();
    btn.appendChild(createComposerIconSvg(INSTRUCTIONS_ICON_SVG));

    btn.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        onInstructionsClick?.();
    };

    promptButton.insertAdjacentElement('afterend', btn);
    if (!container.contains(btn)) {
        container.appendChild(btn);
    }
    currentInstructionsButton = btn;
    btn.style.setProperty('display', instructionsButtonVisible ? 'flex' : 'none', 'important');
}

function createAndInjectButton(container: HTMLElement, sibling: Element) {
    const siblingEl = sibling as HTMLElement;
    const pickStyleSource = (): HTMLElement => {
        const candidates = Array.from(container.querySelectorAll<HTMLElement>('button, div[role="button"]'))
            .filter((el) => el !== siblingEl && !el.hasAttribute(PROMPT_BTN_ATTR) && !el.hasAttribute(INSTR_BTN_ATTR));
        const iconClassCandidates = candidates.filter((el) => /\bicon-button\b/.test(el.className));
        const pool = iconClassCandidates.length ? iconClassCandidates : candidates;
        if (!pool.length) return siblingEl;

        const siblingRect = siblingEl.getBoundingClientRect();
        pool.sort((a, b) => {
            const aRect = a.getBoundingClientRect();
            const bRect = b.getBoundingClientRect();
            const ad = Math.abs(aRect.left - siblingRect.left);
            const bd = Math.abs(bRect.left - siblingRect.left);
            return ad - bd;
        });
        return pool[0] as HTMLElement;
    };

    const styleSource = pickStyleSource();
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = PROMPT_BTN_ID;
    btn.setAttribute(PROMPT_BTN_ATTR, 'true');
    btn.setAttribute('aria-label', 'Prompts');
    btn.setAttribute('title', 'Prompts');
    btn.className = 'gp-prompt-btn';

    // Copy computed styles for width/height and force circular icon button
    const computed = window.getComputedStyle(styleSource);
    const parsedHeight = Number.parseFloat(computed.height || '');
    const iconButtonSize = Number.isFinite(parsedHeight) && parsedHeight > 0
        ? Math.max(36, Math.min(44, Math.round(parsedHeight)))
        : 40;

    applyCircularIconButtonStyles(btn, iconButtonSize);
    ensurePromptButtonStyle();

    btn.appendChild(createComposerIconSvg(PROMPT_ICON_SVG));

    btn.style.opacity = '1';

    // Events
    btn.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        onClickHandler?.();
    };

    sibling.insertAdjacentElement('afterend', btn);
    if (!container.contains(btn)) {
        container.appendChild(btn);
    }
    currentButton = btn;
    attachInstructionsButton(container, btn, iconButtonSize);
    log('Injected button');
}

/* ------------------------------------------------------------------ *
 * Project system-prompt injection (auto-applied on blank conversations)
 * ------------------------------------------------------------------ */

import { subscribePageChanges } from '../dom/pageObserver';
import {
    PROJECT_INSTRUCTIONS_END_MARKER,
    PROJECT_INSTRUCTIONS_MARKER,
    composerContainsInstructions,
    composerIsEmpty,
    dispatchComposerInputEvents,
    formatProjectInstructionPrefix,
    insertTextIntoComposer,
    prependTextIntoComposer
} from './composer';

const INSTRUCTION_PILL_ID = 'gp-project-instructions-pill';

function escapeHtml(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function composerRoot(composer: HTMLElement): HTMLElement {
    return (
        composer.closest<HTMLElement>('input-area-v2, [data-node-type="input-area"], .input-area') ||
        composer.parentElement ||
        composer
    );
}

function ensurePillStyle(): void {
    if (document.getElementById('gp-project-instructions-pill-style')) return;
    const style = document.createElement('style');
    style.id = 'gp-project-instructions-pill-style';
    style.textContent = `
      #gp-project-instructions-pill {
        display: inline-flex;
        align-items: center;
        gap: 8px;
        max-width: 100%;
        margin: 0 0 8px;
        padding: 5px 12px;
        border-radius: 999px;
        border: 1px solid color-mix(in srgb, currentColor 24%, transparent);
        background: color-mix(in srgb, currentColor 8%, transparent);
        color: inherit;
        font: 12px/18px "Google Sans Flex", "Google Sans", "Helvetica Neue", sans-serif;
        box-sizing: border-box;
      }
      #gp-project-instructions-pill .gp-pill-bolt {
        flex: 0 0 auto;
        font-size: 13px;
        line-height: 1;
      }
      #gp-project-instructions-pill .gp-pill-text {
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      #gp-project-instructions-pill .gp-pill-remove {
        appearance: none;
        border: none;
        background: transparent;
        padding: 2px 4px;
        margin: 0 -4px 0 0;
        border-radius: 6px;
        color: inherit;
        opacity: 0.78;
        font: inherit;
        font-weight: 600;
        cursor: pointer;
        flex: 0 0 auto;
      }
      #gp-project-instructions-pill .gp-pill-remove:hover {
        opacity: 1;
        background: color-mix(in srgb, currentColor 14%, transparent);
      }
    `;
    document.head.appendChild(style);
}

function findInstructionPill(): HTMLElement | null {
    return document.getElementById(INSTRUCTION_PILL_ID);
}

function renderInstructionPill(
    composer: HTMLElement,
    projectName: string,
    onManualRemove?: () => void
): void {
    removeInstructionPill();
    ensurePillStyle();

    const pill = document.createElement('div');
    pill.id = INSTRUCTION_PILL_ID;
    pill.innerHTML = `
      <span class="gp-pill-bolt" aria-hidden="true">⚡</span>
      <span class="gp-pill-text">${escapeHtml(projectName || 'Project')} Instructions Applied</span>
      <button type="button" class="gp-pill-remove" aria-label="Remove injected instructions">Remove</button>
    `;
    pill.querySelector('.gp-pill-remove')?.addEventListener('click', () => {
        onManualRemove?.();
        removeProjectInstructions(composer);
    });

    const root = composerRoot(composer);
    root.insertBefore(pill, composer);
}

export function removeInstructionPill(): void {
    findInstructionPill()?.remove();
}

/** Offsets of the instruction block within `full`, or null without one. */
function findInstructionsBlock(full: string): { start: number; end: number } | null {
    const start = full.indexOf(PROJECT_INSTRUCTIONS_MARKER);
    if (start === -1) return null;

    const sentinelClose = full.indexOf(PROJECT_INSTRUCTIONS_END_MARKER, start);
    let close = -1;
    if (sentinelClose >= 0) {
        close = sentinelClose + PROJECT_INSTRUCTIONS_END_MARKER.length;
    } else {
        const newlineClose = full.indexOf('\n]', start);
        close = newlineClose >= 0
            ? newlineClose + 2
            : full.indexOf(']', start + PROJECT_INSTRUCTIONS_MARKER.length) + 1;
    }
    return { start, end: close > start ? close : full.length };
}

/**
 * DOM range covering the instruction block and the blank line that was inserted
 * after it, leaving the user's own text and line breaks untouched.
 */
export function instructionsBlockRange(composer: HTMLElement): Range | null {
    const block = findInstructionsBlock(composer.textContent || '');
    if (!block) return null;

    const texts: Text[] = [];
    const walker = document.createTreeWalker(composer, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) texts.push(walker.currentNode as Text);

    const range = document.createRange();
    let offset = 0;
    let startSet = false;
    for (const node of texts) {
        const next = offset + node.data.length;
        if (!startSet && block.start < next) {
            range.setStart(node, block.start - offset);
            startSet = true;
        }
        if (startSet && block.end <= next) {
            let end = block.end - offset;
            while (end < block.end - offset + 2 && node.data[end] === '\n') end += 1;
            range.setEnd(node, end);
            if (end === node.data.length) extendOverSeparator(range, composer, node);
            return range;
        }
        offset = next;
    }
    return null;
}

/** Editors keep each line in its own element: take the one empty line along. */
function extendOverSeparator(range: Range, composer: HTMLElement, last: Text): void {
    let line: Node = last;
    while (line.parentNode && line.parentNode !== composer) line = line.parentNode;
    let next = line.nextSibling;
    // Siblings of a bare text node are inline content of the same line.
    if (line === last) {
        if (next?.nodeName === 'BR') {
            range.setEndAfter(next.nextSibling?.nodeName === 'BR' ? next.nextSibling : next);
        }
        return;
    }
    if (next && !(next.textContent || '').trim()) next = next.nextSibling;
    if (next) range.setEnd(next, 0);
}

/** Strips the injected instruction block from the composer, keeping user text. */
function stripInstructionsBlock(composer: HTMLElement): void {
    const range = instructionsBlockRange(composer);
    const selection = window.getSelection();
    if (range && selection) {
        composer.focus();
        selection.removeAllRanges();
        selection.addRange(range);
        // Through the editor's own command, like the insertion.
        if (document.execCommand?.('delete') && !composerContainsInstructions(composer)) {
            dispatchComposerInputEvents(composer);
            return;
        }
    }

    // Fallback for editors that reject the command; loses formatting.
    const full = composer.textContent || '';
    const block = findInstructionsBlock(full);
    if (!block) return;
    const before = full.slice(0, block.start).replace(/\s+$/, '');
    const after = full.slice(block.end).replace(/^\s+/, '');
    composer.textContent = before && after ? `${before}\n${after}` : before || after;
    dispatchComposerInputEvents(composer);
}

export interface ProjectInstructionPayload {
    systemPrompt: string;
    notes?: string;
    projectName: string;
    /** Called when the user removes the block via the status pill. */
    onManualRemove?: () => void;
}

/**
 * Injects the formatted project instructions (system prompt and notes) into a
 * blank composer and shows the in-composer status pill. Returns false when
 * injection is not applicable (empty prompt, non-blank composer, or an
 * existing block).
 */
export function injectProjectInstructions(
    composer: HTMLElement,
    payload: ProjectInstructionPayload
): boolean {
    const block = formatProjectInstructionPrefix(payload.systemPrompt, payload.notes ?? '');
    if (!block) return false;
    if (composerContainsInstructions(composer)) return false;
    if (!composerIsEmpty(composer)) return false;

    insertTextIntoComposer(composer, block);
    dispatchComposerInputEvents(composer);
    renderInstructionPill(composer, payload.projectName, payload.onManualRemove);
    return true;
}

/**
 * Manual variant used by the header "Add instructions" button: unlike the
 * automatic injection it also works when the composer already holds text, in
 * which case the block is prepended in front of the user's draft.
 */
export function prependProjectInstructions(
    composer: HTMLElement,
    payload: ProjectInstructionPayload
): boolean {
    const block = formatProjectInstructionPrefix(payload.systemPrompt, payload.notes ?? '');
    if (!block) return false;
    if (composerContainsInstructions(composer)) return false;

    if (composerIsEmpty(composer)) {
        insertTextIntoComposer(composer, block);
    } else {
        prependTextIntoComposer(composer, block);
    }
    dispatchComposerInputEvents(composer);
    renderInstructionPill(composer, payload.projectName, payload.onManualRemove);
    return true;
}

/** Removes the injected block and the status pill, re-syncing Gemini's state. */
export function removeProjectInstructions(composer: HTMLElement): void {
    stripInstructionsBlock(composer);
    removeInstructionPill();
}

