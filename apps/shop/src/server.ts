import type { SignedHeaders, VerificationResult } from '@webhook-rescue/core';
import {
  deriveControlKey,
  deriveDestinationKey,
  isValidEventId,
  settings,
  verify,
} from '@webhook-rescue/core';
import type { FastifyInstance, FastifyReply, FastifyRequest, FastifyServerOptions } from 'fastify';
import { fastify } from 'fastify';
import { z } from 'zod';
import { shopModes } from './mode.ts';
import type { ShopStore } from './store.ts';

export type ShopServerOptions = {
  store: ShopStore;
  masterKeys: readonly Uint8Array[];
  logger?: FastifyServerOptions['logger'];
  now?: () => number;
};

type ShopRequest = FastifyRequest<{ Params: { shopId: string } }>;

const orderSchema = z.object({
  item: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .refine((value) => !value.includes('\0')),
  quantity: z.int().min(1).max(100),
});

const modeSchema = z.object({ mode: z.enum(shopModes) });

const busyRetryAfterSeconds = 5;

function readSignedHeaders(request: FastifyRequest): Partial<SignedHeaders> {
  const read = (name: keyof SignedHeaders) => {
    const value = request.headers[name];
    return typeof value === 'string' ? { [name]: value } : {};
  };
  return { ...read('webhook-id'), ...read('webhook-timestamp'), ...read('webhook-signature') };
}

function readBody(request: FastifyRequest): Buffer {
  return Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
}

function parseJson(body: Buffer): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(body.toString('utf8')) };
  } catch {
    return { ok: false };
  }
}

export function createShopServer(options: ShopServerOptions): FastifyInstance {
  const { store, masterKeys, now = Date.now } = options;
  const server = fastify({ logger: options.logger ?? false, bodyLimit: settings.maxBodyBytes });

  server.removeAllContentTypeParsers();
  server.addContentTypeParser('*', { parseAs: 'buffer' }, (_request, body, done) => {
    done(null, body);
  });

  server.addHook('onRequest', async (request, reply) => {
    const { shopId } = request.params as { shopId?: string };
    if (shopId !== undefined && !isValidEventId(shopId)) {
      await reply.code(404).send({ error: 'not_found' });
    }
  });

  const authenticate = (
    request: ShopRequest,
    deriveKey: (masterKey: Uint8Array, id: string) => Buffer,
  ): VerificationResult =>
    verify(
      masterKeys.map((masterKey) => deriveKey(masterKey, request.params.shopId)),
      readSignedHeaders(request),
      readBody(request),
      now(),
    );

  const refuse = (reply: FastifyReply, result: Extract<VerificationResult, { ok: false }>) =>
    reply.code(401).send({ error: result.reason });

  server.get('/health', () => ({ status: 'ok' }));

  server.get('/shops/:shopId/health', async (request: ShopRequest, reply) => {
    const mode = await store.getMode(request.params.shopId);
    return mode === 'down'
      ? reply.code(503).send({ status: 'down' })
      : reply.send({ status: 'ok' });
  });

  server.post('/shops/:shopId/orders', async (request: ShopRequest, reply) => {
    const { shopId } = request.params;
    const signature = authenticate(request, deriveDestinationKey);
    if (!signature.ok) {
      return refuse(reply, signature);
    }
    const mode = await store.getMode(shopId);
    switch (mode) {
      case 'down':
      case 'broken':
        return reply.code(500).send({ error: 'broken' });
      case 'missing':
        return reply.code(404).send({ error: 'not_found' });
      case 'rejecting':
        return reply.code(422).send({ error: 'rejected' });
      case 'busy':
        return reply
          .code(429)
          .header('retry-after', String(busyRetryAfterSeconds))
          .send({ error: 'busy' });
      case 'ok':
      case 'losing':
        break;
    }
    const json = parseJson(readBody(request));
    if (!json.ok) {
      return reply.code(400).send({ error: 'invalid_json' });
    }
    const order = orderSchema.safeParse(json.value);
    if (!order.success) {
      return reply.code(422).send({ error: 'invalid_order' });
    }
    const result = await store.createOrder(shopId, signature.id, order.data);
    if (mode === 'losing') {
      reply.hijack();
      request.raw.socket.destroy();
      return reply;
    }
    return reply.code(result === 'created' ? 201 : 200).send({ result });
  });

  server.put('/shops/:shopId/mode', async (request: ShopRequest, reply) => {
    const signature = authenticate(request, deriveControlKey);
    if (!signature.ok) {
      return refuse(reply, signature);
    }
    const json = parseJson(readBody(request));
    const parsed = modeSchema.safeParse(json.ok ? json.value : undefined);
    if (!parsed.success) {
      return reply.code(422).send({ error: 'invalid_mode' });
    }
    await store.setMode(request.params.shopId, parsed.data.mode);
    return reply.send({ mode: parsed.data.mode });
  });

  server.get('/shops/:shopId/summary', async (request: ShopRequest, reply) => {
    const signature = authenticate(request, deriveControlKey);
    return signature.ok
      ? reply.send(await store.getSummary(request.params.shopId))
      : refuse(reply, signature);
  });

  return server;
}
