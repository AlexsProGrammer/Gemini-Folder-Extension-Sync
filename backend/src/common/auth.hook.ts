import { Logger } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { ApiKeyIdentity, ApiKeyRegistry } from './guards/api-key.registry';

const SYNC_PREFIX = '/api/v1/sync/';
const ACCOUNT_ID_PATTERN = /^[0-9a-f]{64}$/;

export const MAX_LOGIN_FAILURES = 20;
export const LOGIN_FAILURE_WINDOW_MS = 10 * 60_000;
const MAX_TRACKED_CLIENTS = 10_000;

interface FailureWindow {
  count: number;
  resetAt: number;
}

/** Counts failed logins per client in memory, in fixed windows. */
export class FailedLoginLimiter {
  private readonly windows = new Map<string, FailureWindow>();
  private nextSweepAt = 0;

  constructor(private readonly maxEntries = MAX_TRACKED_CLIENTS) {}

  get size(): number {
    return this.windows.size;
  }

  /** Records one failure. Returns the seconds to wait if the client is over the limit, else 0. */
  recordFailure(client: string, now = Date.now()): number {
    if (now >= this.nextSweepAt) {
      this.sweep(now);
    }

    let window = this.windows.get(client);
    if (!window || window.resetAt <= now) {
      this.windows.delete(client);
      if (this.windows.size >= this.maxEntries) {
        this.sweep(now);
      }
      if (this.windows.size >= this.maxEntries) {
        // Still full: drop the oldest entry (Map keeps insertion order).
        this.windows.delete(this.windows.keys().next().value as string);
      }
      window = { count: 0, resetAt: now + LOGIN_FAILURE_WINDOW_MS };
      this.windows.set(client, window);
    }

    window.count += 1;
    return window.count > MAX_LOGIN_FAILURES ? Math.ceil((window.resetAt - now) / 1000) : 0;
  }

  private sweep(now: number): void {
    for (const [client, window] of this.windows) {
      if (window.resetAt <= now) {
        this.windows.delete(client);
      }
    }
    this.nextSweepAt = now + LOGIN_FAILURE_WINDOW_MS;
  }
}

type AuthenticatedRequest = FastifyRequest & { apiKeyIdentity?: ApiKeyIdentity };

/**
 * `onRequest` hook for the sync routes. It runs before the body is read, so a
 * request without a usable key costs almost nothing.
 */
export function createSyncAuthHook(registry: ApiKeyRegistry) {
  const logger = new Logger('Auth');
  const limiter = new FailedLoginLimiter();

  return async (request: AuthenticatedRequest, reply: FastifyReply) => {
    // The matched route also covers percent-encoded spellings of the path; the
    // raw URL covers requests that match no route.
    const isSyncRequest =
      request.routeOptions.url?.startsWith(SYNC_PREFIX) === true || request.url.startsWith(SYNC_PREFIX);
    if (!isSyncRequest || request.method === 'OPTIONS') {
      return;
    }

    const accountId = (request.params as { accountId?: string } | undefined)?.accountId;
    const validAccountId = accountId !== undefined && ACCOUNT_ID_PATTERN.test(accountId);
    // Only a well-formed ID is logged, and only its start.
    const account = validAccountId ? accountId.slice(0, 8) : '-';

    const header = request.headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
    const identity = registry.resolve(token);

    if (!identity) {
      const retryAfter = limiter.recordFailure(request.ip);
      const reason = token ? 'unknown key' : 'missing key';
      logger.warn(`Failed login: reason="${reason}" account=${account}`);
      if (retryAfter > 0) {
        return reply
          .code(429)
          .header('Retry-After', retryAfter)
          .send({ statusCode: 429, message: 'Too many failed logins. Try again later.' });
      }
      return reply
        .code(401)
        .send({ statusCode: 401, message: 'Invalid or missing API key.', error: 'Unauthorized' });
    }

    // A malformed ID is left to the controller, which answers 400.
    if (validAccountId && !identity.allowsAllAccounts && !identity.allowedAccounts.has(accountId)) {
      logger.warn(`Denied: reason="account not allowed" key=${identity.name} account=${account}`);
      return reply.code(403).send({
        statusCode: 403,
        message: 'This API key is not authorized for this account.',
        error: 'Forbidden'
      });
    }

    request.apiKeyIdentity = identity;
  };
}
