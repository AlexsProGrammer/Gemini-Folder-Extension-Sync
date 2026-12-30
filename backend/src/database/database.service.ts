import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import * as schema from './schema';

export type AppDatabase = BetterSQLite3Database<typeof schema>;

@Injectable()
export class DatabaseService implements OnModuleInit, OnModuleDestroy {
  private sqlite: Database.Database | null = null;
  private drizzleDb: AppDatabase | null = null;
  /** Beside `dist` (and `src`), so it does not depend on the working directory. */
  migrationsFolder = resolve(__dirname, '../../drizzle');

  async onModuleInit(): Promise<void> {
    if (!existsSync(resolve(this.migrationsFolder, 'meta', '_journal.json'))) {
      throw new Error(
        `Database migrations are missing: "${this.migrationsFolder}" does not contain them. ` +
          'Deploy the "drizzle" folder of the backend next to "dist".'
      );
    }

    const dbPath = process.env.DB_PATH || './data/sync.db';
    mkdirSync(dirname(dbPath), { recursive: true });

    try {
      this.sqlite = new Database(dbPath);
    } catch (err) {
      if ((err as { code?: string } | null)?.code === 'SQLITE_CANTOPEN') {
        let dirInfo = '';
        try {
          const st = statSync(dirname(dbPath));
          dirInfo =
            ` Directory ${dirname(dbPath)} is owned by uid ${st.uid} gid ${st.gid} ` +
            `(mode ${(st.mode & 0o777).toString(8)}).`;
        } catch {
          dirInfo = ` Directory ${dirname(dbPath)} could not be inspected.`;
        }
        throw new Error(
          `SQLite: cannot open database file "${resolve(dbPath)}" (SQLITE_CANTOPEN).` +
            `${dirInfo} The process runs as uid ${process.getuid?.() ?? 'unknown'} ` +
            `(container user "node", uid 1000). If the uid differs from the directory owner, ` +
            `fix ownership of the host ./data bind-mount directory, e.g. ` +
            `"chown -R 1000:1000 ./data" on the host. ` +
            `Original error: ${(err as Error).message}`
        );
      }
      throw err;
    }
    this.sqlite.pragma('journal_mode = WAL');
    this.sqlite.pragma('synchronous = NORMAL');
    this.sqlite.pragma('busy_timeout = 5000');
    this.drizzleDb = drizzle(this.sqlite, { schema });

    migrate(this.drizzleDb, { migrationsFolder: this.migrationsFolder });
  }

  get database(): AppDatabase {
    if (!this.drizzleDb) {
      throw new Error('Database is not initialized yet.');
    }
    return this.drizzleDb;
  }

  runImmediateTransaction<T>(fn: () => T): T {
    if (!this.sqlite) {
      throw new Error('Database is not initialized yet.');
    }
    return this.sqlite.transaction(fn).immediate();
  }

  /** Throws when the database cannot be read. */
  ping(): void {
    if (!this.sqlite) {
      throw new Error('Database is not initialized yet.');
    }
    this.sqlite.prepare('SELECT 1 FROM sync_blobs LIMIT 1').get();
  }

  /** Copies the database while the server keeps running. */
  async backupTo(file: string): Promise<void> {
    if (!this.sqlite) {
      throw new Error('Database is not initialized yet.');
    }
    await this.sqlite.backup(file);
  }

  async onModuleDestroy(): Promise<void> {
    this.sqlite?.close();
    this.sqlite = null;
    this.drizzleDb = null;
  }
}