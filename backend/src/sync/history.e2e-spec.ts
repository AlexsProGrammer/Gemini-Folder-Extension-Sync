import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Test } from '@nestjs/testing';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import Database from 'better-sqlite3';
import supertest from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../app.module';
import { configureApp, createAdapter } from '../configure-app';
import { BackupService } from '../database/backup.service';
import { DatabaseService } from '../database/database.service';

const ACCOUNT_ID = 'e'.repeat(64);
const OTHER_ACCOUNT_ID = 'f'.repeat(64);
const OWNER_KEY = 'owner_test_key_1234567890';
const BOUND_KEY = 'bound_test_key_1234567890';
const IV = Buffer.from('iv').toString('base64');
const cipher = (version: number): string => Buffer.from(`cipher-${version}`).toString('base64');

describe('History, backups and health (e2e)', () => {
  let directory: string;
  let dbPath: string;
  let app: NestFastifyApplication;
  let request: supertest.Agent;

  const auth = (token: string): Record<string, string> => ({ Authorization: `Bearer ${token}` });
  const url = `/api/v1/sync/${ACCOUNT_ID}`;
  const push = (version: number, baseVersion?: number) =>
    request
      .post(url)
      .set(auth(OWNER_KEY))
      .send({ version, baseVersion, ciphertext: cipher(version), iv: IV, updatedAt: 1000 + version });
  const history = async () => (await request.get(`${url}/history`).set(auth(OWNER_KEY)).expect(200)).body;

  async function start(): Promise<void> {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(createAdapter());
    await configureApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    request = supertest(app.getHttpServer());
  }

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'gemini-sync-history-'));
    dbPath = join(directory, 'sync.db');
    vi.stubEnv('API_KEY', OWNER_KEY);
    vi.stubEnv('API_KEY_BOUND', BOUND_KEY);
    vi.stubEnv('API_KEY_BOUND_ACCOUNTS', OTHER_ACCOUNT_ID);
    vi.stubEnv('DB_PATH', dbPath);
    await start();
  });

  afterEach(async () => {
    await app.close();
    rmSync(directory, { recursive: true, force: true });
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('keeps every replaced version with its content', async () => {
    await push(1).expect(201);
    expect(await history()).toEqual([]);
    await push(2, 1).expect(201);
    await push(3, 2).expect(201);

    const entries = await history();
    expect(entries).toEqual([
      { id: expect.any(Number), version: 2, updatedAt: 1002, replacedAt: expect.any(Number), size: cipher(2).length + IV.length },
      { id: expect.any(Number), version: 1, updatedAt: 1001, replacedAt: expect.any(Number), size: cipher(1).length + IV.length }
    ]);

    const oldest = await request.get(`${url}/history/${entries[1].id}`).set(auth(OWNER_KEY)).expect(200);
    expect(oldest.body).toMatchObject({ accountId: ACCOUNT_ID, version: 1, updatedAt: 1001, ciphertext: cipher(1), iv: IV });
  });

  it('adds nothing for a rejected or repeated push', async () => {
    await push(1).expect(201);
    await push(2, 1).expect(201);
    await push(2, 1).expect(201);
    await push(3, 1).expect(409);
    await push(2_000_000, 2).expect(400);
    expect(await history()).toHaveLength(1);
  });

  it('removes what the retention rules no longer keep', async () => {
    vi.stubEnv('HISTORY_MAX_MB', '0.00001');
    await push(1).expect(201);
    for (let version = 2; version <= 6; version += 1) await push(version, version - 1).expect(201);
    expect((await history()).map((entry: { version: number }) => entry.version)).toEqual([5, 4, 3]);
  });

  it('protects the history like the sync routes', async () => {
    await push(1).expect(201);
    await push(2, 1).expect(201);
    const [entry] = await history();

    await request.get(`${url}/history`).expect(401);
    await request.get(`${url}/history/${entry.id}`).set(auth('wrong-key')).expect(401);
    await request.get(`${url}/history`).set(auth(BOUND_KEY)).expect(403);
    await request.get(`${url}/history/${entry.id}`).set(auth(BOUND_KEY)).expect(403);
    // An ID of another account is not readable through one's own.
    await request.get(`/api/v1/sync/${OTHER_ACCOUNT_ID}/history/${entry.id}`).set(auth(BOUND_KEY)).expect(404);
    await request.get(`${url}/history/abc`).set(auth(OWNER_KEY)).expect(400);
    await request.get(`${url}/history/999999`).set(auth(OWNER_KEY)).expect(404);
  });

  it('answers 304 without reading the ciphertext', async () => {
    await push(1).expect(201);
    const prepare = vi.spyOn(Database.prototype, 'prepare');

    await request.get(url).set(auth(OWNER_KEY)).set('If-None-Match', '"v1-1001"').expect(304);

    const statements = prepare.mock.calls.map(([statement]) => String(statement));
    expect(statements.some((statement) => statement.includes('sync_blobs'))).toBe(true);
    expect(statements.join('\n')).not.toContain('ciphertext');
  });

  it('writes backups that open with the same rows, and keeps the newest', async () => {
    vi.stubEnv('BACKUP_KEEP', '2');
    await app.close();
    await start();
    await push(1).expect(201);
    await push(2, 1).expect(201);

    const backups = app.get(BackupService);
    await backups.run(new Date('2026-01-01T00:00:00Z'));
    await backups.run(new Date('2026-01-02T00:00:00Z'));
    const newest = await backups.run(new Date('2026-01-03T00:00:00Z'));

    expect(readdirSync(join(directory, 'backups')).sort()).toEqual([
      'sync-2026-01-02T00-00-00-000Z.db',
      'sync-2026-01-03T00-00-00-000Z.db'
    ]);
    const copy = new Database(newest, { readonly: true });
    expect(copy.prepare('SELECT account_id, version FROM sync_blobs').all()).toEqual([
      { account_id: ACCOUNT_ID, version: 2 }
    ]);
    expect(copy.prepare('SELECT version, ciphertext FROM sync_blob_history').all()).toEqual([
      { version: 1, ciphertext: cipher(1) }
    ]);
    copy.close();
  });

  it('reports a database that cannot be read', async () => {
    await request.get('/health').expect(200);
    const other = new Database(dbPath);
    other.exec('DROP TABLE sync_blobs');
    other.close();
    await request.get('/health').expect(503);
  });

  it('keeps the data of a database made before the migrations', async () => {
    await app.close();
    rmSync(dbPath);
    const old = new Database(dbPath);
    old.exec(
      'CREATE TABLE sync_blobs (account_id TEXT PRIMARY KEY, version INTEGER NOT NULL, ' +
        'ciphertext TEXT NOT NULL, iv TEXT NOT NULL, updated_at INTEGER NOT NULL)'
    );
    old.prepare('INSERT INTO sync_blobs VALUES (?, ?, ?, ?, ?)').run(ACCOUNT_ID, 7, cipher(7), IV, 1007);
    old.close();

    await start();

    const current = await request.get(url).set(auth(OWNER_KEY)).expect(200);
    expect(current.body).toMatchObject({ version: 7, ciphertext: cipher(7) });
    await push(8, 7).expect(201);
    expect(await history()).toMatchObject([{ version: 7 }]);
  });
});

describe('startup', () => {
  it('stops with a clear error when the migrations are missing', async () => {
    const service = new DatabaseService();
    service.migrationsFolder = join(tmpdir(), 'gemini-sync-no-migrations');
    await expect(service.onModuleInit()).rejects.toThrow(/Database migrations are missing/);
  });
});
