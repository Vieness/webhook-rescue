import { describe, expect, it } from 'vitest';
import { classify, maxAttempts, parseRetryAfter, probeDelay, retryDelay } from '../src/index.ts';

const now = Date.parse('2027-01-01T00:00:00Z');
const minute = 60_000;
const respond = (status: number, retryAfter: string | null = null) =>
  classify({ kind: 'response', status, retryAfter }, now);

describe('classify', () => {
  it.each([200, 201, 204, 299])('treats %i as delivered', (status) => {
    expect(respond(status)).toEqual({ kind: 'success' });
  });

  it.each([400, 413, 415, 422])('treats %i as bad data', (status) => {
    expect(respond(status)).toEqual({ kind: 'bad_data' });
  });

  it.each([301, 302, 401, 403, 404, 405, 408, 409, 500, 502, 503, 504])('retries %i', (status) => {
    expect(respond(status)).toEqual({ kind: 'retry', overloaded: false, retryAfterMs: null });
  });

  it('retries timeouts and network errors', () => {
    const retry = { kind: 'retry', overloaded: false, retryAfterMs: null };
    expect(classify({ kind: 'timeout' }, now)).toEqual(retry);
    expect(classify({ kind: 'network_error' }, now)).toEqual(retry);
  });

  it('stops on 410', () => {
    expect(respond(410)).toEqual({ kind: 'gone' });
  });

  it('marks 429 as overloaded and reads Retry-After', () => {
    expect(respond(429, '30')).toEqual({ kind: 'retry', overloaded: true, retryAfterMs: 30_000 });
    expect(respond(503, '30')).toMatchObject({ overloaded: false, retryAfterMs: 30_000 });
    expect(respond(500, '30')).toMatchObject({ retryAfterMs: null });
  });
});

describe('parseRetryAfter', () => {
  it('reads seconds and dates and ignores the rest', () => {
    expect(parseRetryAfter('Fri, 01 Jan 2027 00:01:00 GMT', now)).toBe(minute);
    expect(parseRetryAfter('Thu, 31 Dec 2026 00:00:00 GMT', now)).toBe(0);
    expect(parseRetryAfter('-5', now)).toBeNull();
    expect(parseRetryAfter('soon', now)).toBeNull();
    expect(parseRetryAfter(null, now)).toBeNull();
  });
});

describe('delays', () => {
  it('grows and adds up to twenty percent of jitter', () => {
    expect([1, 2, 3, 4].map((attempt) => retryDelay(attempt, null, 0))).toEqual([
      10_000,
      minute,
      5 * minute,
      15 * minute,
    ]);
    expect(retryDelay(1, null, 1)).toBe(12_000);
  });

  it('respects Retry-After but never exceeds the queue limit', () => {
    expect(retryDelay(1, 2 * minute, 0)).toBe(2 * minute);
    expect(retryDelay(4, null, 1)).toBe(15 * minute);
    expect(retryDelay(1, 60 * minute, 0)).toBe(15 * minute);
  });

  it('refuses to plan a retry after the last attempt', () => {
    expect(maxAttempts).toBe(5);
    expect(() => retryDelay(maxAttempts, null, 0)).toThrow();
  });

  it('probes less often after every failed round', () => {
    expect([0, 1, 2, 3, 4, 50].map((round) => probeDelay(round, null) / minute)).toEqual([
      1, 2, 4, 8, 15, 15,
    ]);
  });
});
