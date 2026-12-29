import { storageLocalGet, storageLocalSet } from './webext';

const ACCOUNT_INDEX_PATTERN = /\/u\/(\d+)/;
const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;

/** The account button in Google's top bar: the only element identity is read from. */
const ACCOUNT_BUTTON_SELECTOR = 'a[href*="accounts.google.com/SignOutOptions"]';
/** Page areas that hold user or model content, which can contain any link. */
const CONTENT_AREAS = 'main, [contenteditable], rich-textarea, user-query, model-response, message-content';

const FALLBACK_PREFIX = 'account_index_';
/** Highest `/u/<n>` index whose fallback workspace is recognized. */
const MAX_ACCOUNT_INDEX = 20;

/**
 * How certain the active account is. `unknown` carries the hash of the local
 * fallback workspace of this URL index; it is never synced.
 */
export type AccountResolution =
  | { state: 'confirmed'; email: string; hash: string }
  | { state: 'remembered'; hash: string }
  | { state: 'unknown'; hash: string };

/**
 * Persistent account identity registry.
 *
 * - `byHash` is authoritative for the local vault: the workspace partition of
 *   an account can only be decrypted with that account's raw identifier, so
 *   the mapping must survive browser restarts even when the profile badge is
 *   not currently rendered in the DOM.
 * - `byIndex` keeps identity sticky for the URL-index fallback (`/u/N`): when
 *   the email badge cannot be read, the index reuses the last email seen at
 *   that index instead of minting an unstable `account_index_N` identity.
 */
const IDENTITY_REGISTRY_KEY = 'gemini_account_identity_registry';

interface AccountIdentityRegistry {
  byHash: Record<string, string>;
  byIndex: Record<string, string>;
}

const memoryByHash = new Map<string, string>();
const memoryByIndex = new Map<string, string>();

function emptyRegistry(): AccountIdentityRegistry {
  return { byHash: {}, byIndex: {} };
}

function asRegistry(raw: unknown): AccountIdentityRegistry {
  if (!raw || typeof raw !== 'object') return emptyRegistry();
  const candidate = raw as Partial<AccountIdentityRegistry>;
  const byHash: Record<string, string> = {};
  const byIndex: Record<string, string> = {};
  if (candidate.byHash && typeof candidate.byHash === 'object') {
    Object.entries(candidate.byHash as Record<string, unknown>).forEach(([hash, raw2]) => {
      if (typeof raw2 === 'string' && /^[0-9a-f]{64}$/.test(hash)) byHash[hash] = raw2;
    });
  }
  if (candidate.byIndex && typeof candidate.byIndex === 'object') {
    Object.entries(candidate.byIndex as Record<string, unknown>).forEach(([index, raw2]) => {
      if (typeof raw2 === 'string' && /^\d+$/.test(index)) byIndex[index] = raw2;
    });
  }
  return { byHash, byIndex };
}

/**
 * Records a resolved identity so the vault can re-derive the workspace key
 * later and the index fallback stays sticky. Best-effort: failures never
 * break account resolution.
 */
export async function rememberAccountIdentity(
  rawIdentifier: string,
  accountHash: string,
  accountIndex?: string
): Promise<void> {
  const hashMatches = memoryByHash.get(accountHash) === rawIdentifier;
  const indexMatches = accountIndex === undefined || memoryByIndex.get(accountIndex) === rawIdentifier;
  if (hashMatches && indexMatches) {
    return;
  }

  memoryByHash.set(accountHash, rawIdentifier);
  if (accountIndex !== undefined) {
    memoryByIndex.set(accountIndex, rawIdentifier);
  }
  try {
    const result = await storageLocalGet<Record<string, unknown>>([IDENTITY_REGISTRY_KEY]);
    const registry = asRegistry(result[IDENTITY_REGISTRY_KEY]);
    if (
      registry.byHash[accountHash] === rawIdentifier &&
      (accountIndex === undefined || registry.byIndex[accountIndex] === rawIdentifier)
    ) {
      return;
    }
    registry.byHash[accountHash] = rawIdentifier;
    if (accountIndex !== undefined) {
      registry.byIndex[accountIndex] = rawIdentifier;
    }
    await storageLocalSet({ [IDENTITY_REGISTRY_KEY]: registry });
  } catch (error) {
    console.warn('[gemini-projects] identity registry write failed', error);
  }
}

/** True for the hash of a `/u/<n>` fallback ID, which belongs to no known account. */
export async function isFallbackAccountHash(accountHash: string): Promise<boolean> {
  return (await findFallbackIdentifier(accountHash)) !== null;
}

export function getFallbackAccountHash(accountIndex: string): Promise<string> {
  return getAccountIdHash(`${FALLBACK_PREFIX}${accountIndex}`);
}

async function findFallbackIdentifier(accountHash: string): Promise<string | null> {
  for (let index = 0; index < MAX_ACCOUNT_INDEX; index += 1) {
    if ((await getFallbackAccountHash(String(index))) === accountHash) return `${FALLBACK_PREFIX}${index}`;
  }
  return null;
}

/**
 * Resolves the raw identifier that owns a workspace partition hash. Returns
 * null when the identity is unknown in this context — the caller must then
 * treat the partition as locked rather than fabricating a new one.
 */
export async function getRawIdentifierForHash(accountHash: string): Promise<string | null> {
  const memory = memoryByHash.get(accountHash) ?? (await findFallbackIdentifier(accountHash));
  if (memory) return memory;

  try {
    const result = await storageLocalGet<Record<string, unknown>>([IDENTITY_REGISTRY_KEY]);
    const registry = asRegistry(result[IDENTITY_REGISTRY_KEY]);
    const registered = registry.byHash[accountHash];
    if (registered) {
      memoryByHash.set(accountHash, registered);
      return registered;
    }
  } catch (error) {
    console.warn('[gemini-projects] identity registry read failed', error);
  }

  // Last resort: the account button, accepted only when the derived hash
  // matches the requested partition exactly.
  for (const email of readAccountButtonEmails()) {
    if ((await getAccountIdHash(email)) === accountHash) {
      void rememberAccountIdentity(email, accountHash);
      return email;
    }
  }
  return null;
}

export function getAccountIndex(): string {
  if (typeof window === 'undefined' || !window.location) return '0';
  const match = window.location.pathname.match(ACCOUNT_INDEX_PATTERN);
  return match?.[1] ?? '0';
}

/**
 * Re-applies the `/u/<index>/` account scope of the page that is currently
 * rendering to an extension-generated navigation target.
 *
 * Gemini serves every signed-in Google account under a `/u/<index>/` URL
 * prefix. A URL without the prefix is resolved by Google to the browser's
 * *default* account, so hard-navigating to one (e.g. `window.location.assign`
 * on a new-chat target) performs a full page reload and silently switches the
 * active Google account. Gemini's own links avoid this via SPA navigation;
 * any URL the extension assigns or renders as an href must carry the prefix
 * of the account the user is currently working in.
 */
export function withActiveAccountScope(href: string): string {
  if (typeof window === 'undefined' || !window.location) return href;
  const prefix = window.location.pathname.match(ACCOUNT_INDEX_PATTERN)?.[0];
  if (!prefix) return href;

  if (/^https?:\/\//i.test(href)) {
    // Absolute URL: only augment same-origin targets that lack a prefix.
    try {
      const url = new URL(href);
      if (url.origin !== window.location.origin) return href;
      if (ACCOUNT_INDEX_PATTERN.test(url.pathname)) return href;
      url.pathname = `${prefix}${url.pathname}`;
      return url.href;
    } catch {
      return href;
    }
  }

  if (href.startsWith(prefix) || ACCOUNT_INDEX_PATTERN.test(href)) return href;
  return `${prefix}${href.startsWith('/') ? '' : '/'}${href}`;
}

/**
 * Strips any origin and `/u/<n>` account-index prefix from a Gemini chat URL
 * so synced `lastUrl` values remain account-index-independent across devices
 * (preventing cross-device `/u/0` <-> `/u/1` sync ping-pong loops).
 */
export function normalizeCanonicalChatUrl(rawUrl: string | undefined, conversationId: string): string {
  const fallback = `/app/${conversationId}`;
  if (!rawUrl) return fallback;
  try {
    const parsed = new URL(rawUrl, 'https://gemini.google.com');
    const stripped = parsed.pathname.replace(ACCOUNT_INDEX_PATTERN, '');
    if (stripped.startsWith('/app/') || stripped.startsWith('/gem/')) {
      return stripped;
    }
    return fallback;
  } catch {
    return fallback;
  }
}

/** Distinct emails shown by Google's account button. */
export function readAccountButtonEmails(): string[] {
  const emails = new Map<string, string>();
  if (typeof document === 'undefined') return [];

  document.querySelectorAll<HTMLAnchorElement>(ACCOUNT_BUTTON_SELECTOR).forEach((link) => {
    if (link.closest(CONTENT_AREAS)) return;
    try {
      const url = new URL(link.href);
      if (url.hostname !== 'accounts.google.com' || !url.pathname.startsWith('/SignOutOptions')) return;
    } catch {
      return;
    }
    const label = `${link.getAttribute('aria-label') ?? ''} ${link.getAttribute('title') ?? ''}`;
    const email = label.match(EMAIL_PATTERN)?.[0];
    if (email) emails.set(email.toLowerCase(), email);
  });
  return Array.from(emails.values());
}

async function readRegistry(): Promise<AccountIdentityRegistry> {
  try {
    const result = await storageLocalGet<Record<string, unknown>>([IDENTITY_REGISTRY_KEY]);
    return asRegistry(result[IDENTITY_REGISTRY_KEY]);
  } catch (error) {
    console.warn('[gemini-projects] identity registry read failed', error);
    return emptyRegistry();
  }
}

/** Reads the identity recorded for a /u/<index>/ URL scope, if any. */
async function readRememberedEmail(accountIndex: string): Promise<string | null> {
  const remembered = (await readRegistry()).byIndex[accountIndex];
  return remembered && !remembered.startsWith(FALLBACK_PREFIX) ? remembered : null;
}

/**
 * Resolves the active account. Only the account button confirms it. With
 * several emails shown, only the remembered one is accepted, so another
 * account can never take over the workspace.
 */
export async function resolveAccount(): Promise<AccountResolution> {
  const accountIndex = getAccountIndex();
  const emails = readAccountButtonEmails();
  const remembered = await readRememberedEmail(accountIndex);
  const email = emails.length === 1
    ? emails[0]
    : emails.find((candidate) => candidate.toLowerCase() === remembered?.toLowerCase());

  if (email) {
    const hash = await getAccountIdHash(email);
    await rememberAccountIdentity(email, hash, accountIndex);
    return { state: 'confirmed', email, hash };
  }
  if (emails.length === 0 && remembered) {
    return { state: 'remembered', hash: await getAccountIdHash(remembered) };
  }
  if (emails.length > 1) {
    console.info('[gemini-projects] several accounts shown; none can be confirmed', emails.length);
  }
  return { state: 'unknown', hash: await getFallbackAccountHash(accountIndex) };
}

/** `alice@example.com` -> `a…@example.com`, for console output. */
export function maskEmail(value: string): string {
  const at = value.indexOf('@');
  return at > 0 ? `${value[0]}…${value.slice(at)}` : value;
}

export interface AccountIdentityDebugInfo {
  accountIndex: string;
  state: AccountResolution['state'];
  accountHash: string;
  /** Masked emails the account button shows. */
  candidates: string[];
  registry: AccountIdentityRegistry;
}

/** Diagnostic snapshot for comparing identity resolution across windows/devices. */
export async function debugAccountIdentity(): Promise<AccountIdentityDebugInfo> {
  const resolution = await resolveAccount();
  const registry = await readRegistry();
  const mask = (record: Record<string, string>) =>
    Object.fromEntries(Object.entries(record).map(([key, value]) => [key, maskEmail(value)]));
  return {
    accountIndex: getAccountIndex(),
    state: resolution.state,
    accountHash: resolution.hash,
    candidates: readAccountButtonEmails().map(maskEmail),
    registry: { byHash: mask(registry.byHash), byIndex: mask(registry.byIndex) }
  };
}

/**
 * Clears the per-index identity map so identity is re-resolved from the page.
 * `byHash` is deliberately kept: it is required to decrypt existing local vault
 * partitions and deleting it would lock the user out of data.
 */
export async function resetStickyAccountIdentities(): Promise<void> {
  try {
    const registry = await readRegistry();
    registry.byIndex = {};
    memoryByIndex.clear();
    await storageLocalSet({ [IDENTITY_REGISTRY_KEY]: registry });
    console.info('[gemini-projects] sticky per-index identities cleared; identity will be re-resolved from the page');
  } catch (error) {
    console.warn('[gemini-projects] sticky identity reset failed', error);
  }
}

const accountIdHashCache = new Map<string, string>();

export async function getAccountIdHash(rawIdentifier: string): Promise<string> {
  const normalized = rawIdentifier.toLowerCase().trim();
  const cached = accountIdHashCache.get(normalized);
  if (cached) return cached;
  const data = new TextEncoder().encode(normalized);
  const digest = await crypto.subtle.digest('SHA-256', data as unknown as BufferSource);
  const hash = Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
  accountIdHashCache.set(normalized, hash);
  return hash;
}
