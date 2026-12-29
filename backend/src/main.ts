import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { config as loadEnv } from 'dotenv';
import { AppModule } from './app.module';
import { configureApp, createAdapter } from './configure-app';

loadEnv();

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestFastifyApplication>(AppModule, createAdapter());

  await configureApp(app);
  // On SIGTERM and SIGINT: closes the database, then exits.
  app.enableShutdownHooks();

  const port = Number(process.env.PORT) || 3350;

  await app.listen(port, '0.0.0.0');
}

void bootstrap();
