import { Logger, ValidationPipe } from '@nestjs/common';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import helmet from '@fastify/helmet';
import cors from '@fastify/cors';
import { createSyncAuthHook } from './common/auth.hook';
import { ApiKeyRegistry } from './common/guards/api-key.registry';

const BODY_LIMIT_BYTES = 10_485_760;

const isHopCount = (value: string): boolean => /^\d+$/.test(value);

export function parseTrustProxy(raw: string | undefined): boolean | string | string[] {
  const trimmed = raw?.trim();
  // Fastify no longer supports hop counts: they cannot check who sent the header.
  if (!trimmed || isHopCount(trimmed)) {
    return ['loopback', 'uniquelocal'];
  }
  const lower = trimmed.toLowerCase();
  if (lower === 'true') {
    return true;
  }
  if (lower === 'false') {
    return false;
  }
  const parts = trimmed
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length === 0) {
    return ['loopback', 'uniquelocal'];
  }
  return parts.length === 1 ? parts[0] : parts;
}

function parseCorsOrigin(raw: string | undefined): boolean | string[] {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return false;
  }
  const origins = trimmed
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);
  return origins.length > 0 ? origins : false;
}

export function createAdapter(): FastifyAdapter {
  const raw = process.env.TRUST_PROXY?.trim() ?? '';
  const trustProxy = parseTrustProxy(raw);
  const logger = new Logger('TrustProxy');
  if (trustProxy === true) {
    logger.warn(
      'TRUST_PROXY=true trusts X-Forwarded-For without checking who sent it. ' +
        'Clients can fake their IP and get around the failed login limit. List the proxy addresses instead.'
    );
  } else if (isHopCount(raw)) {
    logger.warn(
      `TRUST_PROXY=${raw}: hop counts are no longer supported, using loopback,uniquelocal. List the proxy addresses instead.`
    );
  }

  return new FastifyAdapter({
    bodyLimit: BODY_LIMIT_BYTES,
    trustProxy,
    logger: {
      level: process.env.LOG_LEVEL ?? 'info',
      redact: {
        paths: ['req.headers.authorization', 'req.headers.cookie', 'req.remoteAddress'],
        remove: true
      }
    }
  });
}

/** Setup shared by `main.ts` and the tests. Call before `app.init()` / `app.listen()`. */
export async function configureApp(app: NestFastifyApplication): Promise<void> {
  // HSTS belongs to the TLS proxy; this server speaks plain HTTP.
  await app.register(helmet, { strictTransportSecurity: false });
  await app.register(cors, { origin: parseCorsOrigin(process.env.CORS_ORIGINS) });

  // Added after CORS so that rejected requests still carry the CORS headers.
  const registry = app.get(ApiKeyRegistry, { strict: false });
  app.getHttpAdapter().getInstance().addHook('onRequest', createSyncAuthHook(registry));

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true
    })
  );
}
