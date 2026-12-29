/**
 * Unblocks an account whose stored version number is too high.
 *
 *   npm run account:reset-version -- <accountId>
 *
 * The row is saved to a JSON file next to the database and then removed. The
 * next device that syncs finds nothing on the server and uploads its own copy.
 */
import Database from 'better-sqlite3';
import { config as loadEnv } from 'dotenv';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export function resetAccount(dbPath: string, accountId: string): string {
  if (!/^[0-9a-f]{64}$/.test(accountId)) {
    throw new Error('accountId must be a 64-character hexadecimal SHA-256 hash.');
  }

  const sqlite = new Database(dbPath, { fileMustExist: true });
  try {
    sqlite.pragma('busy_timeout = 5000');
    return sqlite
      .transaction(() => {
        const row = sqlite.prepare('SELECT * FROM sync_blobs WHERE account_id = ?').get(accountId);
        if (!row) {
          throw new Error(`No data stored for account ${accountId.slice(0, 8)}…`);
        }
        const backupPath = join(dirname(dbPath), `reset-${accountId.slice(0, 8)}-${Date.now()}.json`);
        writeFileSync(backupPath, JSON.stringify(row), { mode: 0o600, flag: 'wx' });
        sqlite.prepare('DELETE FROM sync_blobs WHERE account_id = ?').run(accountId);
        return backupPath;
      })
      .immediate();
  } finally {
    sqlite.close();
  }
}

if (require.main === module) {
  loadEnv();
  try {
    const backupPath = resetAccount(process.env.DB_PATH || './data/sync.db', process.argv[2] ?? '');
    console.log(`Account reset. The removed row was saved to ${backupPath}`);
    console.log('Now sync from the device that has the correct data.');
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
