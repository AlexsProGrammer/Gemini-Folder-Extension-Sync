/** Host permission prompt for the extension's own pages. */
type PermissionsRequestFn = (perms: { origins: string[] }) => Promise<boolean> | void;

const globalApi = globalThis as typeof globalThis & {
  browser?: { permissions?: { request?: PermissionsRequestFn } };
  chrome?: { permissions?: { request?: PermissionsRequestFn }; runtime?: { lastError?: { message?: string } } };
};

/**
 * Calls `permissions.request` synchronously: run it inside a click handler
 * without any earlier `await`, or Firefox and Chrome refuse to show the prompt.
 * An already granted permission resolves `true` without a prompt.
 */
export function requestOriginPermissionSync(originPattern: string): Promise<boolean> {
  const api = globalApi.browser ?? globalApi.chrome;
  const permissions = api?.permissions;
  if (!permissions || typeof permissions.request !== 'function') {
    return Promise.reject(new Error('Permissions API is not available in this context.'));
  }

  try {
    const maybePromise = permissions.request({ origins: [originPattern] });
    if (maybePromise && typeof (maybePromise as Promise<boolean>).then === 'function') {
      return maybePromise as Promise<boolean>;
    }
  } catch {
    // Fall through to callback form for Chrome MV3 if needed.
  }

  return new Promise<boolean>((resolve, reject) => {
    const fn = permissions.request as unknown as (
      perms: { origins: string[] },
      cb: (granted: boolean) => void
    ) => void;
    fn({ origins: [originPattern] }, (granted: boolean) => {
      const runtimeError = globalApi.chrome?.runtime?.lastError;
      if (runtimeError) {
        reject(new Error(runtimeError.message || 'Permission request failed.'));
        return;
      }
      resolve(Boolean(granted));
    });
  });
}
