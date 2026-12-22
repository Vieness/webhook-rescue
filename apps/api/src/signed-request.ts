import type { SignedHeaders } from '@webhook-rescue/core';
import type { FastifyRequest } from 'fastify';

export function readSignedHeaders(request: FastifyRequest): Partial<SignedHeaders> {
  const read = (name: keyof SignedHeaders) => {
    const value = request.headers[name];
    return typeof value === 'string' ? { [name]: value } : {};
  };
  return { ...read('webhook-id'), ...read('webhook-timestamp'), ...read('webhook-signature') };
}

export function readBody(request: FastifyRequest): Buffer {
  return Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
}
