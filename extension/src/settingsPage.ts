/**
 * The extension's sync settings page. Server URL, API key, passphrase, backups
 * and the data wipe are handled here, where the Gemini page cannot read them.
 */
import { getRawIdentifierForHash } from './shared/account';
import { exportAllData, importData, triggerImport, type ImportResult } from './shared/backup';
import { generatePassphrase, MIN_NEW_PASSPHRASE_LENGTH, SyncKey } from './shared/crypto';
import { requestOriginPermissionSync } from './shared/permissionRequest';
import { checkServerUrl, hasServerPermission, toPermissionPattern } from './shared/serverOrigin';
import {
  clearSessionPassphrases,
  findSafetyCopy,
  getSyncSettings,
  saveSyncSettings,
  undoLastConflictDecision
} from './shared/storage';
import { openServerHostPermissionPage, requestRemotePull } from './shared/syncClient';
import type { SyncApiResponse, SyncSettings } from './shared/types';
import {
  WIPE_MARKER_KEY,
  errorMessage,
  permissionsContains,
  runtimeSendMessage,
  storageLocalGet,
  storageLocalRemove,
  storageLocalSet
} from './shared/webext';

/**
 * Probe account for the connection test without a known account. It must be 64
 * hex characters to pass the server's path filter and never holds data.
 */
const PROBE_ACCOUNT_ID = '0'.repeat(64);

type Tone = 'ok' | 'error' | '';

function element<T extends HTMLElement = HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`Missing element #${id}`);
  return found as T;
}

function show(target: HTMLElement, message: string, tone: Tone = ''): void {
  target.textContent = message;
  target.classList.remove('ok', 'error');
  if (tone) target.classList.add(tone);
}

/** The account hash of the tab that opened this page, or '' when unknown. */
function readAccountId(): string {
  const value = new URLSearchParams(window.location.search).get('account') ?? '';
  return /^[0-9a-f]{64}$/.test(value) ? value : '';
}

function connectionResult(response: SyncApiResponse<unknown>): [string, Tone] {
  if (response.success) return ['Connection OK — the server has data for this account.', 'ok'];
  switch (response.error) {
    case 'not_found':
      return ['Server reachable — no data for this account yet.', 'ok'];
    case 'unauthorized':
      return ['Invalid API Key (401).', 'error'];
    case 'forbidden':
      return ['API key is not authorized for this account (403).', 'error'];
    case 'network_error':
      return [`Server unreachable${response.message ? ` (${response.message})` : '.'}`, 'error'];
    default:
      return [response.message || `Connection failed (${response.error}).`, 'error'];
  }
}

export async function initSettingsPage(): Promise<void> {
  const accountId = readAccountId();

  const serverUrlInput = element<HTMLInputElement>('gp-server-url');
  const apiKeyInput = element<HTMLInputElement>('gp-api-key');
  const passphraseInput = element<HTMLInputElement>('gp-passphrase');
  const generateButton = element<HTMLButtonElement>('gp-generate');
  const encryptedExport = element<HTMLInputElement>('gp-export-encrypted');
  const readableExport = element<HTMLInputElement>('gp-export-readable');
  const exportPassphrase = element<HTMLInputElement>('gp-export-passphrase');
  const exportRepeat = element<HTMLInputElement>('gp-export-repeat');
  const importPassphrase = element<HTMLInputElement>('gp-import-passphrase');
  const decryptButton = element<HTMLButtonElement>('gp-import-decrypt');
  const globalToggle = element<HTMLInputElement>('gp-global-passphrase');
  const rememberToggle = element<HTMLInputElement>('gp-remember-passphrase');
  const urlNotice = element('gp-url-notice');
  const testButton = element<HTMLButtonElement>('gp-test');
  const testResult = element('gp-test-result');
  const saveButton = element<HTMLButtonElement>('gp-save');
  const saveResult = element('gp-save-result');
  const exportButton = element<HTMLButtonElement>('gp-export');
  const importButton = element<HTMLButtonElement>('gp-import');
  const ioResult = element('gp-io-result');
  const dangerInput = element<HTMLInputElement>('gp-danger-input');
  const dangerButton = element<HTMLButtonElement>('gp-wipe');
  const undoButton = element<HTMLButtonElement>('gp-undo');
  const undoResult = element('gp-undo-result');

  const accountLabel = accountId
    ? (await getRawIdentifierForHash(accountId)) ?? `Account ${accountId.slice(0, 8)}…`
    : '';
  element('gp-account').textContent = accountId
    ? `${accountLabel} (partition ${accountId.slice(0, 16)}…)`
    : 'No account selected. Open this page from Gemini to set a passphrase for one account.';

  function serverUrl(): string {
    return serverUrlInput.value.trim().replace(/\/+$/, '');
  }

  function updateUrlNotice(): void {
    const value = serverUrl();
    const check = value ? checkServerUrl(value) : null;
    if (!check) show(urlNotice, '');
    else if (check.ok) show(urlNotice, check.warning ?? '', 'error');
    else show(urlNotice, check.reason === 'insecure' ? check.message : '', 'error');
  }

  /** Without an account only a passphrase for all accounts can be entered. */
  function updatePassphraseField(): void {
    const global = globalToggle.checked;
    element('gp-passphrase-label').textContent =
      global || !accountId ? 'Master encryption passphrase' : `Passphrase for ${accountLabel}`;
    passphraseInput.disabled = !global && !accountId;
    generateButton.disabled = passphraseInput.disabled;
  }

  function fillPassphrase(settings: SyncSettings): void {
    passphraseInput.value = globalToggle.checked
      ? settings.globalPassphrase ?? ''
      : settings.accountPassphrases[accountId] ?? '';
  }

  async function loadForm(): Promise<void> {
    const settings = await getSyncSettings();
    serverUrlInput.value = settings.serverUrl;
    apiKeyInput.value = settings.apiKey;
    globalToggle.checked = settings.useGlobalPassphrase;
    rememberToggle.checked = settings.rememberPassphraseOnDisk === true;
    fillPassphrase(settings);
    updatePassphraseField();
    updateUrlNotice();
  }

  /**
   * Asks for host access. Must be called directly from a click handler, before
   * any `await`. Returns whether the server may be contacted.
   */
  function requestPermission(url: string, report: (message: string) => void): Promise<boolean> {
    const prompt = requestOriginPermissionSync(toPermissionPattern(url)!);
    return prompt
      .catch(() => false)
      .then(async (granted) => {
        // An older grant that includes the port counts as well.
        if (granted || (await hasServerPermission(permissionsContains, url))) return true;
        const opened = await openServerHostPermissionPage(url);
        report(
          opened.opened
            ? 'Host permission is required. Click "Grant Permission" in the opened window, then try again.'
            : 'Host access to the sync server was denied. Enable it in the browser\'s extension permission settings.'
        );
        return false;
      });
  }

  serverUrlInput.addEventListener('input', updateUrlNotice);
  globalToggle.addEventListener('change', () => {
    updatePassphraseField();
    void getSyncSettings().then(fillPassphrase);
  });

  for (const [buttonId, input] of [
    ['gp-toggle-key', apiKeyInput],
    ['gp-toggle-passphrase', passphraseInput]
  ] as const) {
    const button = element<HTMLButtonElement>(buttonId);
    button.addEventListener('click', () => {
      const reveal = input.type === 'password';
      input.type = reveal ? 'text' : 'password';
      button.textContent = reveal ? 'Hide' : 'Show';
    });
  }

  testButton.addEventListener('click', () => {
    const url = serverUrl();
    const apiKey = apiKeyInput.value.trim();
    const check = checkServerUrl(url);
    if (!check.ok) return show(testResult, check.message, 'error');
    if (!apiKey) return show(testResult, 'Enter the API key first.', 'error');

    const permission = requestPermission(url, (message) => show(testResult, message, 'error'));
    testButton.disabled = true;
    show(testResult, 'Testing…');
    void permission
      .then(async (granted) => {
        if (!granted) return;
        const response = await requestRemotePull({ serverUrl: url, apiKey }, accountId || PROBE_ACCOUNT_ID);
        show(testResult, ...connectionResult(response));
      })
      .catch((error) => show(testResult, `Server unreachable (${errorMessage(error)}).`, 'error'))
      .finally(() => {
        testButton.disabled = false;
      });
  });

  async function save(url: string, apiKey: string, passphrase: string): Promise<void> {
    // Read again: passphrases of other accounts may have changed meanwhile.
    const current = await getSyncSettings();
    const useGlobal = globalToggle.checked;
    const next: SyncSettings = {
      serverUrl: url,
      apiKey,
      useGlobalPassphrase: useGlobal,
      rememberPassphraseOnDisk: rememberToggle.checked,
      accountPassphrases: { ...current.accountPassphrases }
    };
    if (useGlobal) {
      next.globalPassphrase = passphrase;
    } else if (accountId) {
      next.accountPassphrases[accountId] = passphrase;
    } else if (current.globalPassphrase) {
      next.globalPassphrase = current.globalPassphrase;
    }

    // A passphrase already in use stays valid, however short it is.
    let existing = [current.globalPassphrase, ...Object.values(current.accountPassphrases)].includes(passphrase);
    if (accountId) {
      const probe = await requestRemotePull({ serverUrl: url, apiKey }, accountId);
      if (probe.success && 'data' in probe) {
        show(saveResult, 'Unlocking…');
        const key = await SyncKey.create(passphrase, accountId);
        if (!(await key.verifies(probe.data.ciphertext, probe.data.iv))) {
          show(saveResult, 'Wrong encryption passphrase for existing server data. Enter the passphrase used on your other device.', 'error');
          return;
        }
        existing = true;
      }
    }
    const short = passphrase.length > 0 && passphrase.length < MIN_NEW_PASSPHRASE_LENGTH;
    if (short && !existing) {
      show(
        saveResult,
        `A new passphrase needs at least ${MIN_NEW_PASSPHRASE_LENGTH} characters. To enter a shorter one that is already in use, open this page from Gemini.`,
        'error'
      );
      return;
    }
    await saveSyncSettings(next);
    show(
      saveResult,
      'Saved. Open Gemini tabs sync with these settings now.' +
        (short ? ` Your passphrase is shorter than ${MIN_NEW_PASSPHRASE_LENGTH} characters; a longer one is much harder to guess.` : ''),
      'ok'
    );
  }

  /** Puts a new passphrase into the field and shows it, so it can be copied. */
  generateButton.addEventListener('click', () => {
    passphraseInput.value = generatePassphrase();
    passphraseInput.type = 'text';
    element('gp-toggle-passphrase').textContent = 'Hide';
    show(saveResult, 'Store this passphrase somewhere safe before saving. It cannot be recovered.');
  });

  saveButton.addEventListener('click', () => {
    const url = serverUrl();
    const apiKey = apiKeyInput.value.trim();
    const passphrase = passphraseInput.value;
    const check = checkServerUrl(url);
    if (!check.ok) return show(saveResult, check.message, 'error');
    if (!apiKey) return show(saveResult, 'API key is required.', 'error');
    if (!passphrase && !passphraseInput.disabled) {
      return show(saveResult, 'Enter an encryption passphrase.', 'error');
    }

    const permission = requestPermission(url, (message) => show(saveResult, message, 'error'));
    saveButton.disabled = true;
    show(saveResult, 'Saving…');
    void permission
      .then((granted) => (granted ? save(url, apiKey, passphrase) : undefined))
      .catch((error) => {
        console.warn('[gemini-projects] saving sync settings failed', error);
        show(saveResult, `Could not save settings: ${errorMessage(error)}`, 'error');
      })
      .finally(() => {
        saveButton.disabled = false;
      });
  });

  function updateExportFields(): void {
    element('gp-export-encrypted-fields').hidden = !encryptedExport.checked;
    element('gp-export-readable-warning').hidden = encryptedExport.checked;
  }
  encryptedExport.addEventListener('change', updateExportFields);
  readableExport.addEventListener('change', updateExportFields);
  updateExportFields();

  exportButton.addEventListener('click', () => {
    let passphrase: string | undefined;
    if (encryptedExport.checked) {
      passphrase = exportPassphrase.value;
      if (passphrase.length < MIN_NEW_PASSPHRASE_LENGTH) {
        return show(ioResult, `The backup passphrase needs at least ${MIN_NEW_PASSPHRASE_LENGTH} characters.`, 'error');
      }
      if (passphrase !== exportRepeat.value) return show(ioResult, 'The two backup passphrases differ.', 'error');
    }
    exportButton.disabled = true;
    show(ioResult, passphrase ? 'Encrypting…' : '');
    void exportAllData(passphrase)
      .then(() => {
        exportPassphrase.value = '';
        exportRepeat.value = '';
        show(ioResult, 'Backup file downloaded.', 'ok');
      })
      .catch((error) => show(ioResult, `Export failed: ${errorMessage(error)}`, 'error'))
      .finally(() => {
        exportButton.disabled = false;
      });
  });

  /** The encrypted file that waits for its passphrase. */
  let lockedBackup: File | null = null;

  function reportImport(result: ImportResult, file: File): void {
    lockedBackup = result.needsPassphrase ? file : null;
    element('gp-import-unlock').hidden = !result.needsPassphrase;
    if (!result.needsPassphrase) importPassphrase.value = '';
    show(ioResult, result.message, result.success ? 'ok' : 'error');
  }

  importButton.addEventListener('click', () => {
    show(ioResult, '');
    triggerImport(reportImport);
  });

  decryptButton.addEventListener('click', () => {
    const file = lockedBackup;
    if (!file || !importPassphrase.value) return;
    decryptButton.disabled = true;
    show(ioResult, 'Unlocking…');
    void importData(file, importPassphrase.value)
      .then((result) => reportImport(result, file))
      .finally(() => {
        decryptButton.disabled = false;
      });
  });

  const RESOLUTION_LABELS = { keep_local: 'Keep this device', keep_remote: 'Keep other device', merge: 'Merge' };

  async function refreshUndo(): Promise<void> {
    const copy = await findSafetyCopy(accountId || undefined);
    undoButton.disabled = !copy;
    element('gp-undo-info').textContent = copy
      ? `Last decision: "${RESOLUTION_LABELS[copy.resolution]}" on ${new Date(copy.savedAt).toLocaleString()} (partition ${copy.accountHash.slice(0, 8)}…).`
      : 'There is no conflict decision to undo.';
  }

  undoButton.addEventListener('click', () => {
    undoButton.disabled = true;
    void (async () => {
      const copy = await findSafetyCopy(accountId || undefined);
      if (copy && (await undoLastConflictDecision(copy.accountHash))) {
        show(undoResult, 'Restored. An open Gemini tab uploads it the next time you focus it.', 'ok');
      } else {
        show(undoResult, 'Nothing to undo.', 'error');
      }
      await refreshUndo();
    })().catch((error) => {
      show(undoResult, `Could not undo: ${errorMessage(error)}`, 'error');
      undoButton.disabled = false;
    });
  });

  // The wipe button stays disabled until the exact phrase is typed.
  dangerButton.disabled = true;
  dangerInput.addEventListener('input', () => {
    dangerButton.disabled = dangerInput.value !== 'DELETE ALL';
  });
  dangerButton.addEventListener('click', () => {
    if (dangerInput.value !== 'DELETE ALL') return;
    dangerButton.disabled = true;
    void (async () => {
      await clearSessionPassphrases();
      // The marker comes first: from here on open tabs refuse to write.
      await storageLocalSet({ [WIPE_MARKER_KEY]: Date.now() });
      const keys = Object.keys(await storageLocalGet<Record<string, unknown>>(null));
      await storageLocalRemove(keys.filter((key) => key !== WIPE_MARKER_KEY));
      // Open Gemini tabs still hold data and keys in memory.
      await runtimeSendMessage({ action: 'SYNC_DATA_WIPED' });
      dangerInput.value = '';
      await loadForm();
      await refreshUndo();
      show(element('gp-wipe-result'), 'All local data was deleted.', 'ok');
    })().catch((error) => {
      show(element('gp-wipe-result'), `Could not clear storage: ${errorMessage(error)}`, 'error');
      dangerButton.disabled = false;
    });
  });

  await loadForm();
  await refreshUndo();
}

if (document.getElementById('gp-settings-page')) {
  void initSettingsPage().catch((error) => console.warn('[gemini-projects] settings page failed', error));
}
