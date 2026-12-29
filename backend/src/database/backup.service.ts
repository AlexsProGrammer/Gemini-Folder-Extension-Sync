import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import Database from 'better-sqlite3';
import { chmodSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseService } from './database.service';

const HOUR_MS = 60 * 60_000;
const DEFAULT_INTERVAL_HOURS = 24;
const DEFAULT_KEEP = 7;
/** A backup that is already due waits until the server has settled. */
const STARTUP_DELAY_MS = 60_000;
const MAX_TIMER_MS = 2_147_483_647;
const BACKUP_NAME = /^sync-\d{4}-\d{2}-\d{2}T[\d-]+Z\.db$/;

function positive(raw: string | undefined, fallback: number): number {
  const value = Number(raw?.trim() || fallback);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/** Writes a copy of the database once per interval and keeps the newest ones. */
@Injectable()
export class BackupService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BackupService.name);
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private directory = '';
  private intervalMs = 0;
  private keep = DEFAULT_KEEP;

  constructor(@Inject(DatabaseService) private readonly databaseService: DatabaseService) {}

  onModuleInit(): void {
    // Beside the database: `/app/data/backups` in the container.
    this.directory =
      process.env.BACKUP_DIR?.trim() || join(dirname(process.env.DB_PATH || './data/sync.db'), 'backups');
    this.intervalMs = positive(process.env.BACKUP_INTERVAL_HOURS, DEFAULT_INTERVAL_HOURS) * HOUR_MS;
    this.keep = Math.max(1, Math.floor(positive(process.env.BACKUP_KEEP, DEFAULT_KEEP)));
    this.schedule(STARTUP_DELAY_MS);
  }

  onModuleDestroy(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }

  /** Writes one backup now and returns its path. */
  async run(now = new Date()): Promise<string> {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const file = join(this.directory, `sync-${now.toISOString().replace(/[:.]/g, '-')}.db`);
    const partial = `${file}.tmp`;
    try {
      await this.databaseService.backupTo(partial);
      // A single file, without -wal and -shm beside it.
      const copy = new Database(partial);
      try {
        copy.pragma('journal_mode = DELETE');
      } finally {
        copy.close();
      }
      chmodSync(partial, 0o600);
      renameSync(partial, file);
    } catch (error) {
      rmSync(partial, { force: true });
      throw error;
    }
    this.prune();
    return file;
  }

  private names(): string[] {
    try {
      return readdirSync(this.directory).filter((name) => BACKUP_NAME.test(name)).sort();
    } catch {
      return [];
    }
  }

  private prune(): void {
    for (const name of this.names().slice(0, -this.keep)) {
      rmSync(join(this.directory, name), { force: true });
    }
    // Left behind when the server stopped in the middle of a backup.
    for (const name of readdirSync(this.directory)) {
      if (name.endsWith('.db.tmp')) rmSync(join(this.directory, name), { force: true });
    }
  }

  /** Milliseconds until the next backup, counted from the newest existing one. */
  private dueIn(): number {
    const newest = this.names().at(-1);
    return newest ? statSync(join(this.directory, newest)).mtimeMs + this.intervalMs - Date.now() : 0;
  }

  private schedule(minimum: number): void {
    if (this.stopped) return;
    const delay = Math.min(MAX_TIMER_MS, Math.max(minimum, this.dueIn()));
    this.timer = setTimeout(() => void this.tick(), delay);
    this.timer.unref();
  }

  private async tick(): Promise<void> {
    let retry = STARTUP_DELAY_MS;
    try {
      if (this.dueIn() <= 0) {
        this.logger.log(`Backup written: ${await this.run()}`);
      }
    } catch (error) {
      if (this.stopped) return;
      this.logger.error(`Backup failed: ${(error as Error).message}`);
      retry = HOUR_MS;
    }
    this.schedule(retry);
  }
}
