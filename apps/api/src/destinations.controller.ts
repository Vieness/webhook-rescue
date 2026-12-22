import {
  Controller,
  Get,
  HttpCode,
  HttpException,
  Inject,
  Logger,
  Param,
  Post,
  Req,
} from '@nestjs/common';
import type { ControlAction } from '@webhook-rescue/core';
import { authorizeControl, control, isValidEventId, settings } from '@webhook-rescue/core';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { ApiDependencies } from './dependencies.ts';
import { apiDependencies } from './dependencies.ts';
import { readBody, readSignedHeaders } from './signed-request.ts';

const actionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('stop') }),
  z.object({ action: z.literal('resume') }),
  z.object({ action: z.literal('check') }),
  z.object({ action: z.literal('resend'), eventId: z.string().refine(isValidEventId) }),
]);

function parseAction(body: Buffer): ControlAction {
  try {
    return actionSchema.parse(JSON.parse(body.toString('utf8')));
  } catch {
    throw new HttpException({ error: 'invalid_action' }, 422);
  }
}

@Controller('destinations')
export class DestinationsController {
  readonly #logger = new Logger(DestinationsController.name);
  readonly #dependencies: ApiDependencies;

  constructor(@Inject(apiDependencies) dependencies: ApiDependencies) {
    this.#dependencies = dependencies;
  }

  @Get(':destinationId')
  async show(@Param('destinationId') destinationId: string, @Req() request: FastifyRequest) {
    this.#authorize(destinationId, request);
    const { state, overview } = this.#dependencies;
    const [destination, messages, needsAttention] = await Promise.all([
      state.getDestination(destinationId),
      overview.countByStatus(destinationId),
      overview.listNeedsAttention(destinationId, settings.attentionListSize),
    ]);
    return {
      state: destination.state,
      reason: destination.reason,
      nextCheckAt: destination.nextCheckAt,
      messages,
      needsAttention,
    };
  }

  @Post(':destinationId/actions')
  @HttpCode(200)
  async act(@Param('destinationId') destinationId: string, @Req() request: FastifyRequest) {
    this.#authorize(destinationId, request);
    const action = parseAction(readBody(request));
    const result = await control(destinationId, action, this.#dependencies);
    const target =
      action.action === 'resend' ? `${destinationId}/${action.eventId}` : destinationId;
    this.#logger.log(`Action ${action.action} for ${target}: ${result.kind}`);
    if (result.kind === 'nothing_to_resend') {
      throw new HttpException({ error: result.kind }, 409);
    }
    return result.kind === 'applied' ? { state: result.state } : { queued: result.queued };
  }

  #authorize(destinationId: string, request: FastifyRequest): void {
    const { masterKeys, now } = this.#dependencies;
    const authorization = authorizeControl(
      { destinationId, headers: readSignedHeaders(request), body: readBody(request) },
      masterKeys,
      now(),
    );
    if (authorization.ok) {
      return;
    }
    if (authorization.reason === 'unknown_destination') {
      throw new HttpException({ error: 'not_found' }, 404);
    }
    this.#logger.warn(`Refused control of ${destinationId}: ${authorization.reason}`);
    throw new HttpException({ error: authorization.reason }, 401);
  }
}
