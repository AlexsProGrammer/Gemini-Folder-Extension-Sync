import { errorMessage, permissionsContains } from './shared/webext';
import { hasServerPermission, toPermissionPattern } from './shared/serverOrigin';
import { requestOriginPermissionSync } from './shared/permissionRequest';

function parseTargetOrigin(): string | null {
  try {
    const params = new URLSearchParams(window.location.search);
    const raw = params.get('origin');
    if (!raw) return null;
    const url = new URL(raw.trim());
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return url.origin;
  } catch {
    return null;
  }
}

function init(): void {
  const originEl = document.getElementById('gp-origin');
  const grantBtn = document.getElementById('gp-grant-btn') as HTMLButtonElement | null;
  const closeBtn = document.getElementById('gp-close-btn') as HTMLButtonElement | null;
  const statusEl = document.getElementById('gp-status');

  const setStatus = (message: string, tone: 'ok' | 'error' | ''): void => {
    if (!statusEl) return;
    statusEl.textContent = message;
    statusEl.className = tone ? `status ${tone}` : 'status';
  };

  closeBtn?.addEventListener('click', () => {
    window.close();
  });

  const origin = parseTargetOrigin();
  if (!origin || !originEl || !grantBtn) {
    if (originEl) originEl.textContent = 'Invalid or missing server origin.';
    setStatus('Open this page from the extension\'s sync settings page.', 'error');
    return;
  }

  const originPattern = toPermissionPattern(origin)!;
  originEl.textContent = originPattern;
  grantBtn.disabled = false;

  void hasServerPermission(permissionsContains, origin)
    .then((alreadyGranted) => {
      if (alreadyGranted) {
        grantBtn.disabled = true;
        setStatus('Permission is already granted. You can close this window and return to Gemini.', 'ok');
      }
    })
    .catch(() => undefined);

  grantBtn.addEventListener('click', () => {
    setStatus('', '');
    // Synchronous call first — no `await` before `permissions.request()`.
    const requestPromise = requestOriginPermissionSync(originPattern);
    grantBtn.disabled = true;

    void requestPromise
      .then((granted) => {
        if (granted) {
          setStatus('Permission granted! Closing this window…', 'ok');
          setTimeout(() => window.close(), 900);
        } else {
          grantBtn.disabled = false;
          setStatus('Permission was not granted. Click Grant Permission to try again.', 'error');
        }
      })
      .catch((error) => {
        grantBtn.disabled = false;
        setStatus(`Permission request failed: ${errorMessage(error)}`, 'error');
      });
  });
}

init();
