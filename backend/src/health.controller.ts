import { Controller, Get, Inject, ServiceUnavailableException } from '@nestjs/common';
import { DatabaseService } from './database/database.service';

@Controller('health')
export class HealthController {
  constructor(@Inject(DatabaseService) private readonly databaseService: DatabaseService) {}

  @Get()
  check(): { status: 'ok' } {
    try {
      this.databaseService.ping();
    } catch {
      throw new ServiceUnavailableException('The database cannot be read.');
    }
    return { status: 'ok' };
  }
}
