import { openSyncSettingsPage } from '../../../shared/syncClient';
import { syncEngine } from '../../../shared/syncEngine';
import { getFeatureSettings, saveFeatureSettings } from '../../../shared/storage';
import { on } from '../../../shared/eventBus';
import { isMobileEnvironment } from '../../../shared/env';
import type { SyncStatus } from '../../../shared/types';
import { ensureOverlayHost } from '../../dom/anchors';

const ROOT_ID = 'gp-settings-root';

const CLOSE_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';

const STATUS_LABELS: Record<SyncStatus, string> = {
  idle: 'Sync is not set up.',
  unconfigured: 'Sync is not set up.',
  locked: 'Sync is locked.',
  syncing: 'Syncing…',
  synced: 'In sync.',
  offline: 'Offline.',
  conflict: 'Sync conflict.',
  error: 'Sync failed.'
};

// Uses the same design tokens as the conflict dialog.
const STYLE = `
.gp-sync-modal-root {
  all: initial;
  --gp-font: "Google Sans Flex", "Google Sans", "Helvetica Neue", "Segoe UI", Roboto, Arial, sans-serif;
  --gp-fg: #1f1f1f;
  --gp-fg-muted: #5f6368;
  --gp-muted: #747775;
  --gp-border: rgba(60, 64, 67, 0.12);
  --gp-hover: #f1f3f4;
  --gp-surface: #ffffff;
  --gp-surface-2: #f8fafd;
  --gp-shadow: 0 16px 40px rgba(60, 64, 67, 0.18), 0 1px 3px rgba(60, 64, 67, 0.16);
  --gp-accent: #1a73e8;
  --gp-on-accent: #ffffff;
  --gp-focus: #1a73e8;
  --gp-focus-ring: rgba(26, 115, 232, 0.16);
  --gp-input-bg: #f8fafd;
  --gp-danger: #b3261e;
  --gp-success: #188038;
}
.gp-sync-modal-root.gp-sync-dark {
  --gp-fg: #e8eaed;
  --gp-fg-muted: #bdc1c6;
  --gp-muted: #9aa0a6;
  --gp-border: rgba(232, 234, 237, 0.16);
  --gp-hover: rgba(255, 255, 255, 0.08);
  --gp-surface: #202124;
  --gp-surface-2: #292a2d;
  --gp-shadow: 0 24px 52px rgba(0, 0, 0, 0.45), 0 1px 3px rgba(0, 0, 0, 0.36);
  --gp-accent: #8ab4f8;
  --gp-on-accent: #202124;
  --gp-focus: #8ab4f8;
  --gp-focus-ring: rgba(138, 180, 248, 0.22);
  --gp-input-bg: rgba(41, 42, 45, 0.92);
  --gp-danger: #f2b8b5;
  --gp-success: #81c995;
}
.gp-sync-modal-root,
.gp-sync-modal-root * { box-sizing: border-box; }
.gp-sync-modal-root .gp-sync-backdrop {
  position: fixed;
  inset: 0;
  z-index: 999999;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  background: rgba(32, 33, 36, 0.42);
  backdrop-filter: blur(3px);
  font-family: var(--gp-font);
  color: var(--gp-fg);
}
.gp-sync-modal-root .gp-sync-dialog {
  width: 460px;
  max-width: calc(100vw - 32px);
  max-height: calc(100vh - 48px);
  overflow-y: auto;
  background: var(--gp-surface);
  border: 1px solid var(--gp-border);
  border-radius: 24px;
  box-shadow: var(--gp-shadow);
  padding: 22px 24px;
  display: flex;
  flex-direction: column;
  gap: 18px;
}
.gp-sync-modal-root .gp-sync-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}
.gp-sync-modal-root .gp-sync-title-wrap { min-width: 0; }
.gp-sync-modal-root .gp-sync-title {
  margin: 0;
  font-family: var(--gp-font);
  font-size: 19px;
  font-weight: 800;
  letter-spacing: 0.01em;
  color: var(--gp-fg);
}
.gp-sync-modal-root .gp-sync-subtitle {
  margin: 2px 0 0;
  font-size: 13px;
  line-height: 18px;
  color: var(--gp-muted);
}
.gp-sync-modal-root .gp-sync-close {
  flex: 0 0 auto;
  width: 28px;
  height: 28px;
  border: none;
  background: transparent;
  cursor: pointer;
  color: var(--gp-muted);
  border-radius: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
}
.gp-sync-modal-root .gp-sync-close:hover { background: var(--gp-hover); }
.gp-sync-modal-root .gp-sync-close svg { width: 18px; height: 18px; }
.gp-sync-modal-root .gp-sync-section {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.gp-sync-modal-root .gp-sync-section-title {
  font-size: 11px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--gp-muted);
}
.gp-sync-modal-root .gp-sync-check-row {
  display: flex;
  align-items: center;
  gap: 8px;
  cursor: pointer;
  font-size: 13.5px;
  color: var(--gp-fg);
}
.gp-sync-modal-root .gp-sync-check-row input {
  width: 16px;
  height: 16px;
  accent-color: var(--gp-accent);
  margin: 0;
  flex: 0 0 16px;
}
.gp-sync-modal-root .gp-sync-hint {
  margin: 0;
  font-size: 12px;
  line-height: 16px;
  color: var(--gp-muted);
}
.gp-sync-modal-root .gp-sync-actions {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 2px;
}
.gp-sync-modal-root .gp-sync-ghost,
.gp-sync-modal-root .gp-sync-cancel {
  min-width: 88px;
  height: 38px;
  padding: 0 16px;
  border: 1px solid var(--gp-border);
  border-radius: 999px;
  background: transparent;
  color: var(--gp-fg);
  cursor: pointer;
  font-family: var(--gp-font);
  font-size: 13.5px;
  font-weight: 600;
}
.gp-sync-modal-root .gp-sync-ghost:hover,
.gp-sync-modal-root .gp-sync-cancel:hover { background: var(--gp-hover); }
.gp-sync-modal-root .gp-sync-ghost:disabled { opacity: 0.6; cursor: wait; }

/* Mobile (touch-first): bottom-sheet-like full-width dialog, 16px inputs to
   prevent iOS/Android focus zoom, larger touch targets throughout. */
.gp-sync-modal-root.gp-mobile .gp-sync-backdrop {
  padding: 10px 0;
}
.gp-sync-modal-root.gp-mobile .gp-sync-dialog {
  width: 100%;
  max-width: 100vw;
  max-height: calc(100dvh - 20px);
  border-radius: 22px;
  padding: 18px 16px calc(18px + env(safe-area-inset-bottom, 0px));
}
.gp-sync-modal-root.gp-mobile .gp-sync-close {
  width: 36px;
  height: 36px;
}
.gp-sync-modal-root.gp-mobile .gp-sync-check-row input {
  width: 20px;
  height: 20px;
  flex: 0 0 20px;
}
.gp-sync-modal-root.gp-mobile .gp-sync-ghost,
.gp-sync-modal-root.gp-mobile .gp-sync-cancel {
  min-width: 96px;
  height: 42px;
  font-size: 14px;
}
.gp-sync-modal-root .gp-sync-backdrop { pointer-events: auto; }
.gp-sync-modal-root .gp-sync-status { margin: 0; font-size: 13.5px; line-height: 18px; color: var(--gp-fg); }
`;

let activeSettingsCleanup: (() => void) | null = null;

/**
 * Settings dialog inside the Gemini page. It holds nothing secret: the server
 * URL, API key, passphrase, backups and the data wipe live on the extension's
 * own settings page.
 */
export function openSettingsModal(activeAccountId: string): void {
  activeSettingsCleanup?.();
  const container = ensureOverlayHost().shadow;
  container.getElementById(ROOT_ID)?.remove();

  const root = document.createElement('div');
  root.id = ROOT_ID;
  root.className = 'gp-sync-modal-root';
  if (isMobileEnvironment()) root.classList.add('gp-mobile');
  root.innerHTML = `<style>${STYLE}</style>${buildMarkup()}`;
  container.appendChild(root);

  const backdrop = root.querySelector<HTMLElement>('[data-gp-settings-backdrop]')!;
  const statusEl = root.querySelector<HTMLElement>('[data-gp-sync-status]')!;
  const openButton = root.querySelector<HTMLButtonElement>('[data-gp-action="open-sync-settings"]')!;
  const openError = root.querySelector<HTMLElement>('[data-gp-open-error]')!;
  const autoInstructionsToggle = root.querySelector<HTMLInputElement>('[data-gp-feature-auto-instructions]')!;
  const instructionsButtonToggle = root.querySelector<HTMLInputElement>('[data-gp-feature-instructions-button]')!;
  const debugLoggingToggle = root.querySelector<HTMLInputElement>('[data-gp-feature-debug-logging]')!;

  function showStatus(status: SyncStatus, message?: string): void {
    statusEl.textContent = message ? `${STATUS_LABELS[status]} ${message}` : STATUS_LABELS[status];
  }
  showStatus(
    activeAccountId ? syncEngine.getSyncStatus(activeAccountId) : 'unconfigured',
    activeAccountId ? syncEngine.getSyncStatusMessage(activeAccountId) : undefined
  );
  const unsubscribeStatus = on('gemini-workspace:sync-status', (detail) => {
    if (detail.accountId === activeAccountId) showStatus(detail.status, detail.message);
  });

  const applyTheme = () =>
    root.classList.toggle('gp-sync-dark', document.body.className.toLowerCase().includes('dark'));
  applyTheme();
  const themeObserver = new MutationObserver(applyTheme);
  themeObserver.observe(document.body, { attributes: true, attributeFilter: ['class'] });

  function cleanup(): void {
    if (activeSettingsCleanup === cleanup) {
      activeSettingsCleanup = null;
    }
    unsubscribeStatus();
    themeObserver.disconnect();
    document.removeEventListener('keydown', onKeyDown);
    window.removeEventListener('pagehide', cleanup);
    root.remove();
  }
  activeSettingsCleanup = cleanup;

  function onKeyDown(event: KeyboardEvent): void {
    if (event.key === 'Escape') cleanup();
  }
  document.addEventListener('keydown', onKeyDown);
  window.addEventListener('pagehide', cleanup);

  openButton.addEventListener('click', async () => {
    openError.textContent = '';
    const result = await openSyncSettingsPage(activeAccountId);
    if (result.opened) {
      cleanup();
    } else {
      openError.textContent = `Could not open the sync settings${result.error ? ` (${result.error})` : ''}.`;
    }
  });

  // Behavior toggles persist immediately and announce the change so live
  // features (auto-injection, the header badge) react without a reload.
  const persistFeatureSettings = () => {
    saveFeatureSettings({
      autoApplyProjectInstructions: autoInstructionsToggle.checked,
      showInstructionsButton: instructionsButtonToggle.checked,
      debugLogging: debugLoggingToggle.checked
    }).catch((error) => console.warn('[gemini-projects] feature settings save failed', error));
  };
  autoInstructionsToggle.addEventListener('change', persistFeatureSettings);
  instructionsButtonToggle.addEventListener('change', persistFeatureSettings);
  debugLoggingToggle.addEventListener('change', persistFeatureSettings);

  void getFeatureSettings()
    .then((featureSettings) => {
      autoInstructionsToggle.checked = featureSettings.autoApplyProjectInstructions;
      instructionsButtonToggle.checked = featureSettings.showInstructionsButton;
      debugLoggingToggle.checked = featureSettings.debugLogging;
    })
    .catch(() => undefined);

  backdrop.addEventListener('click', (event) => {
    if (event.target === backdrop) cleanup();
  });
  root.querySelectorAll<HTMLButtonElement>('[data-gp-action="close"]').forEach((button) => {
    button.addEventListener('click', cleanup);
  });
}

function buildMarkup(): string {
  return `
    <div class="gp-sync-backdrop" data-gp-settings-backdrop>
      <div class="gp-sync-dialog" role="dialog" aria-modal="true" aria-labelledby="gp-settings-title">
        <div class="gp-sync-header">
          <div class="gp-sync-title-wrap">
            <h2 class="gp-sync-title" id="gp-settings-title">Settings</h2>
            <p class="gp-sync-subtitle">Feature switches and sync status.</p>
          </div>
          <button class="gp-sync-close" data-gp-action="close" type="button" aria-label="Close">${CLOSE_ICON}</button>
        </div>

        <div class="gp-sync-section">
          <div class="gp-sync-section-title">Sync</div>
          <p class="gp-sync-status" data-gp-sync-status role="status" aria-live="polite"></p>
          <div class="gp-sync-actions">
            <button class="gp-sync-ghost" data-gp-action="open-sync-settings" type="button">Open sync settings</button>
          </div>
          <p class="gp-sync-hint">Server, API key, passphrase, backups and data removal open on the extension's own page, out of reach of this website.</p>
          <p class="gp-sync-hint" data-gp-open-error role="alert"></p>
        </div>

        <div class="gp-sync-section">
          <div class="gp-sync-section-title">Behavior</div>
          <label class="gp-sync-check-row">
            <input type="checkbox" data-gp-feature-auto-instructions />
            <span>Automatically add project system prompt &amp; notes to messages in project chats</span>
          </label>
          <p class="gp-sync-hint">
            Prepends the instructions into the chat input when a project chat is opened and re-adds
            them after every message. Removing the ⚡ pill disables it for that conversation.
          </p>
          <label class="gp-sync-check-row">
            <input type="checkbox" data-gp-feature-instructions-button />
            <span>Show an "Add instructions" button in the chat window, next to the prompt library button</span>
          </label>
          <p class="gp-sync-hint">
            The button only appears in projects (and their subfolders) that have a system prompt or
            notes configured, and adds them to the chat input on demand.
          </p>
        </div>

        <div class="gp-sync-section">
          <div class="gp-sync-section-title">Diagnostics</div>
          <label class="gp-sync-check-row">
            <input type="checkbox" data-gp-feature-debug-logging />
            <span>Enable debug logging (verbose [sync-debug] messages in the console)</span>
          </label>
          <p class="gp-sync-hint">
            Prints detailed sync diagnostics (connection, encryption, version comparisons) to the
            browser console. Leave off for normal use; useful only when troubleshooting sync issues.
          </p>
        </div>

        <div class="gp-sync-actions">
          <button class="gp-sync-cancel" data-gp-action="close" type="button">Close</button>
        </div>
      </div>
    </div>
  `;
}
