import type { LoggerService, LogLevel } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { FastifyAdapter } from '@nestjs/platform-fastify';
import type { ReceiveDependencies } from '@webhook-rescue/core';
import { settings } from '@webhook-rescue/core';
import { WebhooksModule } from './webhooks.module.ts';

export async function createApplication(
  dependencies: ReceiveDependencies,
  logger: LoggerService | LogLevel[] | false = ['log', 'warn', 'error'],
): Promise<NestFastifyApplication> {
  const adapter = new FastifyAdapter({ bodyLimit: settings.maxBodyBytes });
  const application = await NestFactory.create<NestFastifyApplication>(
    WebhooksModule.with(dependencies),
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
