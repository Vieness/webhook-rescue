import type { DynamicModule } from '@nestjs/common';
import { Module } from '@nestjs/common';
import type { ApiDependencies } from './dependencies.ts';
import { apiDependencies } from './dependencies.ts';
import { DestinationsController } from './destinations.controller.ts';
import { HealthController } from './health.controller.ts';
import { WebhooksController } from './webhooks.controller.ts';

@Module({})
export class ApiModule {
  static with(dependencies: ApiDependencies): DynamicModule {
    return {
      module: ApiModule,
      controllers: [HealthController, WebhooksController, DestinationsController],
      providers: [{ provide: apiDependencies, useValue: dependencies }],
    };
  }
}
