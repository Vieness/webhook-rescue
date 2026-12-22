import type { IncomingMessage, RequestListener, Server } from 'node:http';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { sign } from '@webhook-rescue/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FetchSender } from '../src/fetch-sender.ts';

const body = Buffer.from('{ "item": "Mug" }');
const headers = {
  ...sign(Buffer.alloc(32, 1), 'evt_1', body, Date.now()),
  'content-type': 'application/json',
};

describe('FetchSender', () => {
  let server: Server;
  let requests: { request: IncomingMessage; body: Buffer }[];
  let respond: RequestListener;
  let sender: FetchSender;

  beforeEach(async () => {
    requests = [];
    server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        requests.push({ request, body: Buffer.concat(chunks) });
        respond(request, response);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    sender = new FetchSender((id) => new URL(`http://127.0.0.1:${String(port)}/${id}`), 300);
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  const send = () => sender.send({ destinationId: 'demo_a', headers, body });

  it('sends the bytes and headers unchanged', async () => {
    respond = (_request, response) => response.writeHead(201).end('ignored');
    expect(await send()).toEqual({ kind: 'response', status: 201, retryAfter: null });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.request.method).toBe('POST');
    expect(requests[0]?.request.url).toBe('/demo_a');
    expect(requests[0]?.request.headers).toMatchObject(headers);
    expect(requests[0]?.body.equals(body)).toBe(true);
  });

  it('reports Retry-After', async () => {
    respond = (_request, response) => response.writeHead(429, { 'retry-after': '5' }).end();
    expect(await send()).toEqual({ kind: 'response', status: 429, retryAfter: '5' });
  });

  it('does not follow redirects', async () => {
    respond = (_request, response) => response.writeHead(307, { location: '/other' }).end();
    expect(await send()).toMatchObject({ status: 307 });
    expect(requests).toHaveLength(1);
  });

  it('gives up on a silent shop', async () => {
    respond = () => undefined;
    expect(await send()).toEqual({ kind: 'timeout' });
    expect(requests).toHaveLength(1);
  });

  it('does not repeat a request by itself when the answer is lost', async () => {
    respond = (_request, response) => response.writeHead(200).end();
    await send();
    respond = (request) => request.socket.destroy();
    expect(await send()).toEqual({ kind: 'network_error' });
    expect(requests).toHaveLength(2);
  });

  it('reports an unreachable shop', async () => {
    const unreachable = new FetchSender(() => new URL('http://127.0.0.1:1/'));
    expect(await unreachable.send({ destinationId: 'demo_a', headers, body })).toEqual({
      kind: 'network_error',
    });
  });
});
