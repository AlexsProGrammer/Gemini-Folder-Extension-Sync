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
