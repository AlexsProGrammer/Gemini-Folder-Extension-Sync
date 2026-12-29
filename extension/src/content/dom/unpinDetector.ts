/**
 * Notices that a chat was unpinned in Gemini. A missing pin icon alone proves
 * nothing (it may simply not be recognized), so a chat must first have been
 * seen with the icon and then appear without it in two scans in a row.
 */
import { findChatRowElement } from './anchors';
import { detectNativePinned, SidebarIndex } from './nativeChats';

const SCANS_WITHOUT_ICON = 2;

export function createUnpinDetector() {
  /** Chats seen pinned in this session, with their scans without the icon. */
  const missing = new Map<string, number>();

  return {
    scan(sidebarRoot: HTMLElement, index: SidebarIndex): { unpinned: Set<string>; pending: boolean } {
      const visible = new Map<string, boolean>();
      for (const { link, conversationId } of index.links) {
        const row = findChatRowElement(link, sidebarRoot, index) || link;
        // A chat may be listed twice; one icon is enough.
        visible.set(conversationId, visible.get(conversationId) === true || detectNativePinned(row));
      }

      const unpinned = new Set<string>();
      let pending = false;
      visible.forEach((hasIcon, conversationId) => {
        if (hasIcon) {
          missing.set(conversationId, 0);
          return;
        }
        const seen = missing.get(conversationId);
        if (seen === undefined) return;
        if (seen + 1 >= SCANS_WITHOUT_ICON) {
          missing.delete(conversationId);
          unpinned.add(conversationId);
        } else {
          missing.set(conversationId, seen + 1);
          pending = true;
        }
      });
      // A chat that left the list is not "without the icon in a row".
      missing.forEach((count, conversationId) => {
        if (count > 0 && !visible.has(conversationId)) missing.set(conversationId, 0);
      });
      return { unpinned, pending };
    },

    forget(conversationId: string): void {
      missing.delete(conversationId);
    },

    reset(): void {
      missing.clear();
    }
  };
}
