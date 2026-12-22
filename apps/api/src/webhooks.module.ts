import type { DynamicModule } from '@nestjs/common';
import { Module } from '@nestjs/common';
import type { ReceiveDependencies } from '@webhook-rescue/core';
import { HealthController } from './health.controller.ts';
import { receiveDependencies, WebhooksController } from './webhooks.controller.ts';

@Module({})
export class WebhooksModule {
  static with(dependencies: ReceiveDependencies): DynamicModule {
    return {
      module: WebhooksModule,
      controllers: [HealthController, WebhooksController],
      providers: [{ provide: receiveDependencies, useValue: dependencies }],
    };
  }
}
