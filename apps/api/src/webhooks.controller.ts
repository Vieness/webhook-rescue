import {
  Controller,
  HttpCode,
  HttpException,
  Inject,
  Logger,
  Param,
  Post,
  Req,
} from '@nestjs/common';
import type { ReceiveDependencies, SignedHeaders } from '@webhook-rescue/core';
import { receiveWebhook } from '@webhook-rescue/core';
import type { FastifyRequest } from 'fastify';

export const receiveDependencies = Symbol('receiveDependencies');

function readSignedHeaders(request: FastifyRequest): Partial<SignedHeaders> {
  const read = (name: keyof SignedHeaders) => {
    const value = request.headers[name];
    return typeof value === 'string' ? { [name]: value } : {};
  };
  return { ...read('webhook-id'), ...read('webhook-timestamp'), ...read('webhook-signature') };
}

@Controller('webhooks')
export class WebhooksController {
  readonly #logger = new Logger(WebhooksController.name);
  readonly #dependencies: ReceiveDependencies;

  constructor(@Inject(receiveDependencies) dependencies: ReceiveDependencies) {
    this.#dependencies = dependencies;
  }

  @Post(':source')
  @HttpCode(200)
  async receive(@Param('source') source: string, @Req() request: FastifyRequest) {
    const result = await receiveWebhook(
      {
        source,
        headers: readSignedHeaders(request),
        contentType: request.headers['content-type'] ?? 'application/octet-stream',
        body: Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0),
      },
      this.#dependencies,
    );
    switch (result.kind) {
      case 'unknown_source':
        throw new HttpException({ error: 'not_found' }, 404);
      case 'too_large':
        throw new HttpException({ error: 'too_large' }, 413);
      case 'refused':
        this.#logger.warn(`Refused a webhook for ${source}: ${result.reason}`);
        throw new HttpException({ error: result.reason }, 401);
      case 'accepted': {
        const { eventId, duplicate, queued } = result;
        const details = `duplicate=${String(duplicate)} queued=${String(queued)}`;
        this.#logger[queued ? 'log' : 'error'](`Accepted ${source}/${eventId} ${details}`);
        return { id: eventId };
      }
    }
  }
}
