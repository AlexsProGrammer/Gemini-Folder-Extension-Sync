/**
 * Remembers the last automatic or manual insertion of project instructions, so
 * a later blank composer can be told apart: the message was sent (insert
 * again) or the user deleted the text (leave it alone).
 */

/** The first message turns the start page into a chat before its turn renders. */
export const SEND_SETTLE_MS = 2_000;
const SEND_POLL_MS = 250;
/** How long the editor gets before the insertion is checked. */
export const VERIFY_DELAY_MS = 300;

export interface InstructionGuardOptions {
  getConversationId: () => string | null;
  countUserTurns: () => number;
  containsInstructions: (composer: HTMLElement) => boolean;
  /** The user removed the text by hand. */
  onDeleted: (conversationId: string | null) => void;
  /** The editor did not keep the inserted text. */
  onRejected: (conversationId: string | null) => void;
}

interface Insertion {
  conversationId: string | null;
  userTurns: number;
}

export interface InstructionGuard {
  /** Call right after the instructions were put into the composer. */
  inserted: (composer: HTMLElement) => void;
  /** Call when the composer is blank again; false means do not insert. */
  mayInsert: () => Promise<boolean>;
  reset: () => void;
}

export function createInstructionGuard(options: InstructionGuardOptions): InstructionGuard {
  let insertion: Insertion | null = null;
  let verifyTimer: number | null = null;

  const reset = (): void => {
    insertion = null;
    if (verifyTimer !== null) window.clearTimeout(verifyTimer);
    verifyTimer = null;
  };

  /** Sent, or the page moved elsewhere: either way not a deletion. */
  const movedOn = (record: Insertion): boolean =>
    options.getConversationId() !== record.conversationId || options.countUserTurns() > record.userTurns;

  return {
    inserted(composer) {
      reset();
      const record: Insertion = {
        conversationId: options.getConversationId(),
        userTurns: options.countUserTurns()
      };
      insertion = record;
      verifyTimer = window.setTimeout(() => {
        verifyTimer = null;
        if (insertion !== record || !composer.isConnected || movedOn(record)) return;
        if (options.containsInstructions(composer)) return;
        insertion = null;
        options.onRejected(record.conversationId);
      }, VERIFY_DELAY_MS);
    },

    async mayInsert() {
      const record = insertion;
      if (!record) return true;
      for (let waited = 0; ; waited += SEND_POLL_MS) {
        // Replaced by a newer insertion or given up while waiting.
        if (insertion !== record) return false;
        // The record is kept: several waiting callers must get the same answer.
        if (movedOn(record)) return true;
        if (waited >= SEND_SETTLE_MS) break;
        await new Promise((resolve) => window.setTimeout(resolve, SEND_POLL_MS));
      }
      insertion = null;
      options.onDeleted(record.conversationId);
      return false;
    },

    reset
  };
}
