import { BadRequestException, ConflictException, Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { DatabaseService } from '../database/database.service';
import { syncBlobHistory, syncBlobs, type SyncBlobHistoryRow, type SyncBlobRow } from '../database/schema';
import { PushSyncDto } from './dto/push-sync.dto';
import { historyMaxBytes, selectExpired } from './history-retention';

// Large, because every autosave of a device that was offline raises the version.
const MAX_VERSION_JUMP = 1_000_000;
const MAX_CLOCK_SKEW_MS = 24 * 60 * 60_000;

export interface SyncConfirmation {
  status: 'success';
  version: number;
  updatedAt: number;
}

export interface VersionConflictBody {
  statusCode: 409;
  message: 'Version conflict detected';
  serverState: SyncBlobRow;
}

export type SyncBlobMeta = Pick<SyncBlobRow, 'version' | 'updatedAt'>;

export type HistoryEntry = Pick<SyncBlobHistoryRow, 'id' | 'version' | 'updatedAt' | 'replacedAt'> & {
  size: number;
};

// octet_length does not load the value; the Base64 text is one byte per character.
const HISTORY_SIZE = sql<number>`octet_length(${syncBlobHistory.ciphertext}) + octet_length(${syncBlobHistory.iv})`;

@Injectable()
export class SyncService {
  constructor(@Inject(DatabaseService) private readonly databaseService: DatabaseService) {}

  getBlob(accountId: string): SyncBlobRow | null {
    const row = this.databaseService.database
      .select()
      .from(syncBlobs)
      .where(eq(syncBlobs.accountId, accountId))
      .get();

    return row ?? null;
  }

  /** Without the ciphertext, for the frequent "did it change?" requests. */
  getBlobMeta(accountId: string): SyncBlobMeta | null {
    const row = this.databaseService.database
      .select({ version: syncBlobs.version, updatedAt: syncBlobs.updatedAt })
      .from(syncBlobs)
      .where(eq(syncBlobs.accountId, accountId))
      .get();

    return row ?? null;
  }

  /** Earlier versions, newest first, without their content. */
  listHistory(accountId: string): HistoryEntry[] {
    return this.databaseService.database
      .select({
        id: syncBlobHistory.id,
        version: syncBlobHistory.version,
        updatedAt: syncBlobHistory.updatedAt,
        replacedAt: syncBlobHistory.replacedAt,
        size: HISTORY_SIZE
      })
      .from(syncBlobHistory)
      .where(eq(syncBlobHistory.accountId, accountId))
      .orderBy(desc(syncBlobHistory.replacedAt), desc(syncBlobHistory.id))
      .all();
  }

  getHistoryVersion(accountId: string, id: number): SyncBlobHistoryRow | null {
    const row = this.databaseService.database
      .select()
      .from(syncBlobHistory)
      .where(and(eq(syncBlobHistory.accountId, accountId), eq(syncBlobHistory.id, id)))
      .get();

    return row ?? null;
  }

  upsertBlob(accountId: string, dto: PushSyncDto): SyncConfirmation {
    if (dto.updatedAt > Date.now() + MAX_CLOCK_SKEW_MS) {
      throw new BadRequestException('updatedAt is more than one day in the future; check the device clock.');
    }

    return this.databaseService.runImmediateTransaction(() => {
      const existing = this.getBlob(accountId);

      if (existing) {
        if (
          existing.version === dto.version &&
          existing.updatedAt === dto.updatedAt &&
          existing.iv === dto.iv &&
          existing.ciphertext === dto.ciphertext
        ) {
          return { status: 'success', version: existing.version, updatedAt: existing.updatedAt };
        }

        // A missing baseVersion never matches, so it cannot overwrite data.
        if (dto.baseVersion !== existing.version || dto.version <= existing.version) {
          throw new ConflictException({
            statusCode: 409,
            message: 'Version conflict detected',
            serverState: existing
          });
        }

        if (dto.version - existing.version > MAX_VERSION_JUMP) {
          throw new BadRequestException(
            `version is more than ${MAX_VERSION_JUMP} above the stored version ${existing.version}.`
          );
        }

        this.databaseService.database
          .insert(syncBlobHistory)
          .values({ ...existing, replacedAt: Date.now() })
          .run();
      }

      this.databaseService.database
        .insert(syncBlobs)
        .values({
          accountId,
          version: dto.version,
          ciphertext: dto.ciphertext,
          iv: dto.iv,
          updatedAt: dto.updatedAt
        })
        .onConflictDoUpdate({
          target: syncBlobs.accountId,
          set: {
            version: dto.version,
            ciphertext: dto.ciphertext,
            iv: dto.iv,
            updatedAt: dto.updatedAt
          }
        })
        .run();

      this.pruneHistory(accountId);

      return { status: 'success', version: dto.version, updatedAt: dto.updatedAt };
    });
  }

  private pruneHistory(accountId: string): void {
    const expired = selectExpired(this.listHistory(accountId), Date.now(), historyMaxBytes());
    if (expired.length > 0) {
      this.databaseService.database.delete(syncBlobHistory).where(inArray(syncBlobHistory.id, expired)).run();
    }
  }
}