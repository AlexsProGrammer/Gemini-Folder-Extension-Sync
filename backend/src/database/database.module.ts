import { Module } from '@nestjs/common';
import { BackupService } from './backup.service';
import { DatabaseService } from './database.service';

@Module({
  providers: [DatabaseService, BackupService],
  exports: [DatabaseService]
})
export class DatabaseModule {}