import type { RequestListener, Server } from 'node:http';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FetchHealthChecker } from '../src/fetch-health-checker.ts';

describe('FetchHealthChecker', () => {
  let server: Server;
  let respond: RequestListener;
  let checker: FetchHealthChecker;

  beforeEach(async () => {
    server = createServer((request, response) => {
      respond(request, response);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    checker = new FetchHealthChecker(
      (id) => new URL(`http://127.0.0.1:${String(port)}/${id}`),
      300,
    );
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it.each([
    { status: 200, healthy: true },
    { status: 204, healthy: true },
    { status: 404, healthy: true },
    { status: 302, healthy: false },
    { status: 429, healthy: false },
    { status: 503, healthy: false },
  ])('reads $status as healthy=$healthy', async ({ status, healthy }) => {
    respond = (_request, response) => response.writeHead(status, { location: '/other' }).end();
    expect(await checker.isHealthy('demo_a')).toBe(healthy);
  });

  it('treats silence and a refused connection as unhealthy', async () => {
    respond = () => undefined;
    expect(await checker.isHealthy('demo_a')).toBe(false);
    const unreachable = new FetchHealthChecker(() => new URL('http://127.0.0.1:1/'));
    expect(await unreachable.isHealthy('demo_a')).toBe(false);
  });
});
