import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Inject,
  Logger,
  NotFoundException,
  Param,
  Post,
  Req,
  Res,
  UseGuards
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { ApiKeyGuard, type RequestWithApiKey } from '../common/guards/api-key.guard';
import { type SyncBlobHistoryRow, type SyncBlobRow } from '../database/schema';
import { PushSyncDto } from './dto/push-sync.dto';
import { HistoryEntry, SyncConfirmation, SyncService } from './sync.service';

const ACCOUNT_ID_PATTERN = /^[0-9a-f]{64}$/;
const HISTORY_ID_PATTERN = /^[1-9][0-9]{0,14}$/;
const NOT_FOUND_MESSAGE = 'No synced workspace found for this account.';

@Controller('api/v1/sync')
@UseGuards(ApiKeyGuard)
export class SyncController {
  private readonly logger = new Logger(SyncController.name);

  constructor(@Inject(SyncService) private readonly syncService: SyncService) {}

  @Get(':accountId')
  getBlob(
    @Param('accountId') accountId: string,
    @Req() request: RequestWithApiKey,
    @Res({ passthrough: true }) reply: FastifyReply
  ): SyncBlobRow | undefined {
    this.assertValidAccountId(accountId);
    this.assertAccountAccess(request, accountId);

    const meta = this.syncService.getBlobMeta(accountId);

    if (!meta) {
      throw new NotFoundException(NOT_FOUND_MESSAGE);
    }

    const etag = this.formatETag(meta.version, meta.updatedAt);
    reply.header('ETag', etag);

    const ifNoneMatch = request.headers?.['if-none-match'];
    if (ifNoneMatch && this.matchesETag(ifNoneMatch, etag)) {
      reply.code(304);
      return;
    }

    const blob = this.syncService.getBlob(accountId);
    if (!blob) {
      throw new NotFoundException(NOT_FOUND_MESSAGE);
    }
    return blob;
  }

  @Get(':accountId/history')
  listHistory(@Param('accountId') accountId: string, @Req() request: RequestWithApiKey): HistoryEntry[] {
    this.assertValidAccountId(accountId);
    this.assertAccountAccess(request, accountId);

    return this.syncService.listHistory(accountId);
  }

  @Get(':accountId/history/:id')
  getHistoryVersion(
    @Param('accountId') accountId: string,
    @Param('id') id: string,
    @Req() request: RequestWithApiKey
  ): SyncBlobHistoryRow {
    this.assertValidAccountId(accountId);
    this.assertAccountAccess(request, accountId);
    if (!HISTORY_ID_PATTERN.test(id)) {
      throw new BadRequestException('The history ID must be a positive number.');
    }

    const version = this.syncService.getHistoryVersion(accountId, Number(id));
    if (!version) {
      throw new NotFoundException('No such version for this account.');
    }
    return version;
  }

  @Post(':accountId')
  pushBlob(
    @Param('accountId') accountId: string,
    @Body() dto: PushSyncDto,
    @Req() request: RequestWithApiKey,
    @Res({ passthrough: true }) reply: FastifyReply
  ): SyncConfirmation {
    this.assertValidAccountId(accountId);
    this.assertAccountAccess(request, accountId);

    const confirmation = this.syncService.upsertBlob(accountId, dto);
    this.logger.log(
      `Push: key=${request.apiKeyIdentity?.name} account=${accountId.slice(0, 8)} version=${confirmation.version}`
    );
    reply.header('ETag', this.formatETag(confirmation.version, confirmation.updatedAt));
    return confirmation;
  }

  private formatETag(version: number, updatedAt: number): string {
    return `"v${version}-${updatedAt}"`;
  }

  private matchesETag(ifNoneMatchHeader: string | string[], etag: string): boolean {
    const raw = Array.isArray(ifNoneMatchHeader) ? ifNoneMatchHeader.join(',') : ifNoneMatchHeader;
    return raw
      .split(',')
      .map((part) => part.trim())
      .some((candidate) => candidate === '*' || candidate === etag);
  }

  private assertValidAccountId(accountId: string): void {
    if (!ACCOUNT_ID_PATTERN.test(accountId)) {
      throw new BadRequestException('accountId must be a 64-character hexadecimal SHA-256 hash.');
    }
  }

  private assertAccountAccess(request: RequestWithApiKey, accountId: string): void {
    const identity = request.apiKeyIdentity;
    if (!identity) {
      throw new ForbiddenException('Invalid or missing API key.');
    }
    if (!identity.allowsAllAccounts && !identity.allowedAccounts.has(accountId)) {
      throw new ForbiddenException('This API key is not authorized for this account.');
    }
  }
}