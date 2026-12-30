import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const syncBlobs = sqliteTable('sync_blobs', {
  accountId: text('account_id').primaryKey(),
  version: integer('version').notNull(),
  ciphertext: text('ciphertext').notNull(),
  iv: text('iv').notNull(),
  updatedAt: integer('updated_at').notNull()
});

/** Replaced versions. The large columns come last, so metadata reads stay cheap. */
export const syncBlobHistory = sqliteTable(
  'sync_blob_history',
  {
    // AUTOINCREMENT: an ID a client has seen is never given to another version.
    id: integer('id').primaryKey({ autoIncrement: true }),
    accountId: text('account_id').notNull(),
    version: integer('version').notNull(),
    updatedAt: integer('updated_at').notNull(),
    replacedAt: integer('replaced_at').notNull(),
    iv: text('iv').notNull(),
    ciphertext: text('ciphertext').notNull()
  },
  (table) => [index('sync_blob_history_account_replaced_idx').on(table.accountId, table.replacedAt)]
);

export type SyncBlobRow = typeof syncBlobs.$inferSelect;
export type NewSyncBlob = typeof syncBlobs.$inferInsert;
export type SyncBlobHistoryRow = typeof syncBlobHistory.$inferSelect;
