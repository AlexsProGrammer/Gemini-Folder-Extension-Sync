/**
 * DOM scanning of Gemini's native sidebar chat rows. Kept free of extension
 * state and import side effects so it can be unit tested.
 */
import { normalizeCanonicalChatUrl } from '../../shared/account';
import { ChatRef } from '../../shared/types';
import { findChatRowElement, getConversationIdFromChatRow, getLinkConversationId } from './anchors';

export const HIDDEN_ATTR = 'data-gp-native-hidden';

/**
 * A wrapper with at most this many links may still be one row that links to the
 * same chat more than once. Larger ones are lists and are never inspected.
 */
const MAX_LINKS_PER_ROW = 4;

/** Built once per scan so that no step has to search the sidebar per chat. */
export interface SidebarIndex {
  links: Array<{ link: HTMLAnchorElement; conversationId: string }>;
  /** Number of conversation links below each ancestor, up to the sidebar root. */
  linkCount: Map<Node, number>;
}

export function buildSidebarIndex(root: HTMLElement): SidebarIndex {
  const index: SidebarIndex = { links: [], linkCount: new Map() };
  for (const link of collectNativeChatLinks(root)) {
    index.links.push({ link, conversationId: getLinkConversationId(link) as string });
    let node: Node | null = link.parentNode;
    while (node) {
      index.linkCount.set(node, (index.linkCount.get(node) ?? 0) + 1);
      if (node === root) break;
      node = node.parentNode;
    }
  }
  return index;
}

/** Per-scan values that would otherwise be looked up once per chat. */
interface HideContext {
  sidebarRoot: HTMLElement;
  sidebarRect: DOMRect;
  projectsHost: HTMLElement | null;
  index: SidebarIndex;
}

export function applyNativeChatVisibility(
  sidebarRoot: HTMLElement,
  chatIndex: ReadonlyMap<string, ChatRef>,
  index: SidebarIndex = buildSidebarIndex(sidebarRoot)
): void {
  const context: HideContext = {
    sidebarRoot,
    sidebarRect: sidebarRoot.getBoundingClientRect(),
    projectsHost: document.getElementById('gemini-projects-host'),
    index
  };
  const touchedNodes = new Set<HTMLElement>();
  // The index covers the whole sidebar, not just the resolved chats list: Gemini
  // can keep pinned conversations in their own group outside of it, and those
  // rows must disappear from the All list as well once the chat joins a
  // project/folder.
  for (const { link, conversationId } of index.links) {
    const target = findNativeChatHideTarget(context, link, conversationId);

    touchedNodes.add(target);
    target.draggable = true;
    if (chatIndex.get(conversationId)?.projectId) {
      target.setAttribute(HIDDEN_ATTR, 'true');
    } else {
      target.removeAttribute(HIDDEN_ATTR);
    }
  }

  sidebarRoot.querySelectorAll<HTMLElement>(`[${HIDDEN_ATTR}]`).forEach((node) => {
    if (!touchedNodes.has(node)) node.removeAttribute(HIDDEN_ATTR);
  });
}

/**
 * Maximum height/width slack of a wrapper that may still be treated as "one
 * chat row". Guards against hiding oversized containers (section bodies,
 * scroll regions) when Gemini nests a conversation unusually deep.
 */
const MAX_NATIVE_ROW_HEIGHT = 120;
const NATIVE_ROW_SELECTOR =
  '[data-test-id="conversation"], gem-nav-list-item, .conversation-container, [role="listitem"], li';

/**
 * Resolves the element to hide for a conversation that lives inside a
 * project/folder.
 *
 * Gemini renders a pinned conversation's pin marker (and other row chrome) as
 * a sibling of the chat link inside the row wrapper. Hiding only the link
 * leaves that chrome behind as a tiny stray marker floating between the
 * remaining rows of the All list. The hide target is therefore the widest
 * ancestor of the link that still belongs exclusively to this one
 * conversation:
 * - every conversation link inside it resolves to the same chat, and
 * - it stays within row-like geometry so large containers are never hidden.
 */
function findNativeChatHideTarget(
  context: HideContext,
  link: HTMLAnchorElement,
  conversationId: string
): HTMLElement {
  const { sidebarRoot, sidebarRect, projectsHost, index } = context;
  /** True when every conversation link inside `node` points to this chat. */
  const isExclusive = (node: HTMLElement): boolean => {
    const count = index.linkCount.get(node) ?? 0;
    if (count <= 1) return true;
    if (count > MAX_LINKS_PER_ROW) return false;
    return Array.from(node.querySelectorAll<HTMLAnchorElement>('a[href]')).every((candidate) => {
      const id = getLinkConversationId(candidate);
      return !id || id === conversationId;
    });
  };

  let best: HTMLElement | null = null;
  let current: HTMLElement | null = link.parentElement;
  while (current && current !== document.body) {
    if (current === sidebarRoot) break;
    if (!sidebarRoot.contains(current)) break;
    if (current.id === 'gemini-projects-host' || (projectsHost && current.contains(projectsHost))) break;

    // A wrapper collapsed by an earlier pass measures 0px; keep it hidden
    // because geometry cannot be verified while it is display:none.
    if (current.hasAttribute(HIDDEN_ATTR)) {
      best = current;
      break;
    }

    // Wrappers that also render other conversations must stay visible.
    if (!isExclusive(current)) break;

    const rect = current.getBoundingClientRect();
    if (rect.height <= 0 || rect.height > MAX_NATIVE_ROW_HEIGHT) break;
    if (rect.width <= 0 || rect.width > sidebarRect.width + 24) break;

    best = current;
    current = current.parentElement;
  }

  if (best) return best;

  // Fallbacks that still avoid leaving row chrome (pin marker, kebab) behind.
  const rowLike = link.closest<HTMLElement>(NATIVE_ROW_SELECTOR);
  if (
    rowLike &&
    sidebarRoot.contains(rowLike) &&
    !(projectsHost && rowLike.contains(projectsHost)) &&
    isExclusive(rowLike)
  ) {
    return rowLike;
  }
  return link;
}

export function collectNativeChatLinks(root: ParentNode): HTMLAnchorElement[] {
  return Array.from(root.querySelectorAll<HTMLAnchorElement>('a[href]')).filter((link) => {
    if (!getLinkConversationId(link)) return false;
    if (link.closest('#gemini-projects-host')) return false;
    return true;
  });
}

export function ensureNativeRowsDraggable(
  sidebarRoot: HTMLElement,
  chatsList: HTMLElement | null,
  index: SidebarIndex = buildSidebarIndex(sidebarRoot)
): void {
  for (const { link } of index.links) {
    const row = (chatsList && findChatRowElement(link, chatsList, index)) || link;
    row.draggable = true;
  }
}

/** Reads the chats currently listed by Gemini; does not modify any state. */
export function scanNativeChats(
  chatsList: HTMLElement,
  chatIndex: ReadonlyMap<string, ChatRef>,
  index?: SidebarIndex
): { updates: ChatRef[]; conversationIds: Set<string> } {
  const updates: ChatRef[] = [];
  const nativeConversationIds = new Set<string>();
  for (const link of collectNativeChatLinks(chatsList)) {
    const row = findChatRowElement(link, chatsList, index) || link;
    const conversationId = getLinkConversationId(link) || getConversationIdFromChatRow(row);
    if (!conversationId) continue;
    nativeConversationIds.add(conversationId);

    const existing = chatIndex.get(conversationId);
    const title = normalizeTitle(link.textContent || row.textContent || existing?.title || '');
    const lastUrl = normalizeCanonicalChatUrl(link.href || existing?.lastUrl, conversationId);
    if (!title && existing?.title) continue;

    updates.push({
      conversationId,
      title: title || existing?.title || 'Untitled chat',
      isPinned: existing?.isPinned === true || detectNativePinned(row as HTMLElement),
      projectId: existing?.projectId ?? null,
      updatedAt: existing?.updatedAt ?? Date.now(),
      lastUrl
    });
  }
  return { updates, conversationIds: nativeConversationIds };
}

/**
 * Best-effort detection of Gemini's native pin state directly from the row
 * DOM. Two signals, checked in order:
 *
 * 1. Gemini's own pin marker: `<gem-icon fonticonname="push_pin">` rendered
 *    with the `conversation-pin-icon` class (localized aria-labels such as
 *    "Angepinnter Chat" / "Pinned chat" are unreliable to parse, so the icon
 *    identity is matched instead).
 * 2. Fallback: any labelled control exposing an "Unpin"-style label (rows
 *    without a visible pin marker but with an unpin action are pinned).
 */
export function detectNativePinned(row: HTMLElement): boolean {
  // Gemini renders the pin badge as a Material "push_pin" font icon inside
  // a gem-icon. Match the icon identity rather than the localized label.
  const pinIcons = row.querySelectorAll<HTMLElement>(
    'gem-icon[fonticonname="push_pin"], mat-icon[fonticon="push_pin"], .conversation-pin-icon'
  );
  if (pinIcons.length > 0) return true;

  const labeled = row.querySelectorAll<HTMLElement>('[aria-label], [title]');
  for (const node of Array.from(labeled)) {
    const label = `${node.getAttribute('aria-label') || ''} ${node.getAttribute('title') || ''}`.toLowerCase();
    if (/unpin|un-pin|nicht anpinnen|anpinnen aufheben|loslösen|取消置顶|取消置頂|解除置顶|取消釘選/.test(label)) {
      return true;
    }
  }
  return false;
}

export function normalizeTitle(value: string): string {
  return value
    .replace(/\s+/g, ' ')
    .replace(/\s*(?:Pinned|已置顶|置顶)\s*$/i, '')
    .trim();
}
