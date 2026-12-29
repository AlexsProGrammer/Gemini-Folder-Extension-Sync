import { Injectable } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import type { RequestWithApiKey } from './guards/api-key.guard';

/**
 * Counts authenticated requests per key name, so devices behind one connection
 * do not block each other. Requests without a key are counted per IP.
 */
@Injectable()
export class KeyThrottlerGuard extends ThrottlerGuard {
  protected async getTracker(req: Record<string, any>): Promise<string> {
    const identity = (req as RequestWithApiKey).apiKeyIdentity;
    return identity ? `key:${identity.name}` : req.ip;
  }
}
