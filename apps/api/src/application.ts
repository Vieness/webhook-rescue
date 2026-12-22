import type { LoggerService, LogLevel } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { FastifyAdapter } from '@nestjs/platform-fastify';
import { settings } from '@webhook-rescue/core';
import { ApiModule } from './api.module.ts';
import type { ApiDependencies } from './dependencies.ts';

export async function createApplication(
  dependencies: ApiDependencies,
  logger: LoggerService | LogLevel[] | false = ['log', 'warn', 'error'],
): Promise<NestFastifyApplication> {
  const adapter = new FastifyAdapter({ bodyLimit: settings.maxBodyBytes });
  const application = await NestFactory.create<NestFastifyApplication>(
    ApiModule.with(dependencies),
    adapter,
    { bodyParser: false, logger },
  );
  const server = adapter.getInstance();
  server.removeAllContentTypeParsers();
  server.addContentTypeParser('*', { parseAs: 'buffer' }, (_request, body, done) => {
    done(null, body);
  });
  return application;
}
