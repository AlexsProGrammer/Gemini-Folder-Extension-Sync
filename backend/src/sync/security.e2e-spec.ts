import { readFileSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import supertest from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../app.module';
import { FailedLoginLimiter, LOGIN_FAILURE_WINDOW_MS } from '../common/auth.hook';
import { configureApp, createAdapter } from '../configure-app';
import { resetAccount } from '../scripts/reset-version';

const TEST_DB_PATH = join(tmpdir(), `gemini-sync-security-${process.pid}.db`);
const ACCOUNT_ID = 'c'.repeat(64);
const OTHER_ACCOUNT_ID = 'd'.repeat(64);
const OWNER_KEY = 'owner_test_key_1234567890';
const BOUND_KEY = 'bound_test_key_1234567890';
const CIPHER = Buffer.from('cipher').toString('base64');
const IV = Buffer.from('iv').toString('base64');

const removeDb = (): void => {
  for (const suffix of ['', '-wal', '-shm']) {
    rmSync(`${TEST_DB_PATH}${suffix}`, { force: true });
  }
};

describe('Sync API security (e2e)', () => {
  let app: NestFastifyApplication;
  let request: supertest.Agent;

  const auth = (token: string): Record<string, string> => ({ Authorization: `Bearer ${token}` });
  const url = `/api/v1/sync/${ACCOUNT_ID}`;
  const push = (body: Record<string, unknown>) =>
    request
      .post(url)
      .set(auth(OWNER_KEY))
      .send({ ciphertext: CIPHER, iv: IV, updatedAt: 1000, ...body });

  beforeEach(async () => {
    vi.stubEnv('API_KEY', OWNER_KEY);
    vi.stubEnv('API_KEY_BOUND', BOUND_KEY);
    vi.stubEnv('API_KEY_BOUND_ACCOUNTS', OTHER_ACCOUNT_ID);
    vi.stubEnv('DB_PATH', TEST_DB_PATH);
    removeDb();

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(createAdapter());
    await configureApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    request = supertest(app.getHttpServer());
  });

  afterEach(async () => {
    await app.close();
    removeDb();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('checks the key before it parses the body', async () => {
    const broken = (token: string) =>
      request.post(url).set(auth(token)).set('Content-Type', 'application/json').send('{"version":');

    await broken('wrong-key').expect(401);
    await broken(BOUND_KEY).expect(403);
    await broken(OWNER_KEY).expect(400);
  });

  it('answers 401 to a 9 MB push without waiting for the body', async () => {
    await app.listen(0, '127.0.0.1');
    const { port } = app.getHttpServer().address() as AddressInfo;

    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest({
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: url,
        headers: {
          Authorization: 'Bearer wrong-key',
          'Content-Type': 'application/json',
          'Content-Length': 9 * 1024 * 1024
        }
      });
      req.on('response', (res) => {
        resolve(res.statusCode ?? 0);
        req.destroy();
      });
      req.on('error', reject);
      req.flushHeaders(); // The body is never sent.
    });

    expect(status).toBe(401);
  });

  it('checks the key for percent-encoded and unknown sync paths', async () => {
    await request.get(`/api/v1/%73ync/${ACCOUNT_ID}`).expect(401);
    await request.post('/api/v1/sync/a/b').send({}).expect(401);
  });

  it('limits failed logins but not valid keys, and logs no secrets', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn');
    for (let i = 0; i < 20; i += 1) {
      await request.get(url).set(auth('wrong-key')).expect(401);
    }

    const limited = await request.get(url).set(auth('wrong-key')).expect(429);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    await request.get(url).set(auth(OWNER_KEY)).expect(404);

    const lines = warn.mock.calls.map(([line]) => String(line));
    expect(lines).toContain('Failed login: reason="unknown key" account=cccccccc');
    expect(lines.join('\n')).not.toContain('wrong-key');
    expect(lines.join('\n')).not.toContain(ACCOUNT_ID);
  });

  it('logs the key name of a successful push', async () => {
    const log = vi.spyOn(Logger.prototype, 'log');
    await push({ version: 1 }).expect(201);
    expect(log).toHaveBeenCalledWith('Push: key=default account=cccccccc version=1');
  });

  it('requires baseVersion once data exists', async () => {
    await push({ version: 1 }).expect(201);
    await push({ version: 2, updatedAt: 1100 }).expect(409);
    await push({ version: 1 }).expect(201); // identical repeat
  });

  it('rejects a version far above the stored one and keeps the account usable', async () => {
    await push({ version: 1 }).expect(201);
    await push({ version: 1_000_002, baseVersion: 1 }).expect(400);
    await push({ version: 2, baseVersion: 1 }).expect(201);
    await push({ version: 1_000_002, baseVersion: 2 }).expect(201);
  });

  it('rejects versions above the general maximum', async () => {
    await push({ version: 1_000_000_001 }).expect(400);
    await push({ version: 1, baseVersion: 1_000_000_001 }).expect(400);
  });

  it('rejects updatedAt more than one day in the future', async () => {
    const day = 24 * 60 * 60_000;
    await push({ version: 1, updatedAt: Date.now() + day + 60_000 }).expect(400);
    await push({ version: 1, updatedAt: Date.now() + day - 60_000 }).expect(201);
  });

  it('limits each key separately', async () => {
    const own = `/api/v1/sync/${OTHER_ACCOUNT_ID}`;
    for (let i = 0; i < 120; i += 1) {
      await request.get(own).set(auth(OWNER_KEY)).expect(404);
    }
    await request.get(own).set(auth(OWNER_KEY)).expect(429);
    await request.get(own).set(auth(BOUND_KEY)).expect(404);
  });

  it('leaves HSTS to the proxy', async () => {
    const response = await request.get('/health').expect(200);
    expect(response.headers['strict-transport-security']).toBeUndefined();
    expect(response.headers['x-content-type-options']).toBe('nosniff');
  });

  it('resets a blocked account and keeps a copy of the row', async () => {
    await push({ version: 1_000_000_000 }).expect(201);

    const backupPath = resetAccount(TEST_DB_PATH, ACCOUNT_ID);
    try {
      expect(JSON.parse(readFileSync(backupPath, 'utf8')).version).toBe(1_000_000_000);
    } finally {
      rmSync(backupPath, { force: true });
    }

    await request.get(url).set(auth(OWNER_KEY)).expect(404);
    await push({ version: 5 }).expect(201);
    expect(() => resetAccount(TEST_DB_PATH, OTHER_ACCOUNT_ID)).toThrow(/No data stored/);
  });
});

describe('FailedLoginLimiter', () => {
  it('starts a new window after ten minutes and stays within its size', () => {
    const limiter = new FailedLoginLimiter(3);
    for (let i = 0; i < 20; i += 1) {
      expect(limiter.recordFailure('a', 1000)).toBe(0);
    }
    expect(limiter.recordFailure('a', 1000)).toBe(LOGIN_FAILURE_WINDOW_MS / 1000);
    expect(limiter.recordFailure('a', 1000 + LOGIN_FAILURE_WINDOW_MS)).toBe(0);

    for (const client of ['b', 'c', 'd', 'e']) {
      limiter.recordFailure(client, 2000 + LOGIN_FAILURE_WINDOW_MS);
    }
    expect(limiter.size).toBe(3);

    limiter.recordFailure('f', 3 * LOGIN_FAILURE_WINDOW_MS);
    expect(limiter.size).toBe(1);
  });
});
