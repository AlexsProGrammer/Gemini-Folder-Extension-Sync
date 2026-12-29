/**
 * Server URL helpers. Kept free of extension APIs so the background worker,
 * the content script and the permission page share one implementation.
 */

function parseHttpUrl(serverUrl: string): URL | null {
  try {
    const url = new URL(serverUrl.trim());
    return url.protocol === 'https:' || url.protocol === 'http:' ? url : null;
  } catch {
    return null;
  }
}

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** Addresses that stay on this machine or the local network. */
function isLocalHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (host === 'localhost' || host.endsWith('.local')) return true;
  if (host.startsWith('[')) {
    // ::1, unique local fc00::/7 and link local fe80::/10.
    return host === '[::1]' || /^\[(f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):/.test(host);
  }
  // The URL parser has already turned every IPv4 spelling into dotted decimal.
  const match = IPV4_RE.exec(host);
  if (!match) return false;
  const [a, b] = [Number(match[1]), Number(match[2])];
  return (
    a === 127 ||
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254)
  );
}

export const INSECURE_URL_MESSAGE =
  'This server address uses http://, which would send the API key unprotected over the internet. ' +
  'Use https:// (http:// is allowed for local network addresses only).';

export const LOCAL_HTTP_WARNING =
  'http:// is not encrypted: anyone on this network can read your API key.';

export type ServerUrlCheck =
  | { ok: true; warning?: string }
  | { ok: false; reason: 'invalid' | 'insecure'; message: string };

export function checkServerUrl(serverUrl: string): ServerUrlCheck {
  const url = parseHttpUrl(serverUrl);
  if (!url) return { ok: false, reason: 'invalid', message: 'Enter a valid http(s) server URL.' };
  if (url.protocol === 'https:') return { ok: true };
  return isLocalHostname(url.hostname)
    ? { ok: true, warning: LOCAL_HTTP_WARNING }
    : { ok: false, reason: 'insecure', message: INSECURE_URL_MESSAGE };
}

/** Firefox match patterns do not allow ports. */
export function toPermissionPattern(serverUrl: string): string | null {
  const url = parseHttpUrl(serverUrl);
  return url ? `${url.protocol}//${url.hostname}/*` : null;
}

/** Comparable form of a server URL: trailing slashes and letter case of the host do not count. */
export function normalizeServerUrl(serverUrl: string): string {
  const url = parseHttpUrl(serverUrl);
  const value = url ? `${url.origin}${url.pathname}` : serverUrl.trim();
  return value.replace(/\/+$/, '');
}

/**
 * True when host access to the server is granted. Chrome users may hold an
 * older grant that includes the port, so that pattern is accepted too.
 * `null` means the context cannot ask. Throws when the browser rejects the
 * port-free pattern.
 */
export async function hasServerPermission<T extends boolean | null>(
  contains: (origins: string[]) => Promise<T>,
  serverUrl: string
): Promise<T | boolean> {
  const pattern = toPermissionPattern(serverUrl);
  const url = parseHttpUrl(serverUrl);
  if (!pattern || !url) return false;
  const granted = await contains([pattern]);
  if (granted !== false || !url.port) return granted;
  try {
    return (await contains([`${url.origin}/*`])) === true;
  } catch {
    // Firefox rejects patterns with a port: that means "not granted".
    return false;
  }
}
