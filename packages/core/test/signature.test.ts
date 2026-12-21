import { describe, expect, it } from 'vitest';
import {
  decodeSecret,
  decodeSecrets,
  deriveControlKey,
  deriveDestinationKey,
  sign,
  verify,
} from '../src/index.ts';

const now = 1_800_000_000_000;
const minute = 60_000;
const body = Buffer.from('{"order": 1}');
const key = Buffer.alloc(32, 1);
const otherKey = Buffer.alloc(32, 2);

describe('signature', () => {
  it('matches the published Standard Webhooks example', () => {
    const headers = sign(
      decodeSecret('whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw'),
      'msg_p5jXN8AQM9LWM0D4loKWxJek',
      Buffer.from('{"test": 2432232314}'),
      1_614_265_330_000,
    );
    expect(headers['webhook-signature']).toBe('v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=');
  });

  it('accepts a request it signed', () => {
    expect(verify([key], sign(key, 'evt_1', body, now), body, now)).toEqual({
      ok: true,
      id: 'evt_1',
    });
  });

  it('rejects a request without headers', () => {
    expect(verify([key], {}, body, now)).toEqual({ ok: false, reason: 'missing_headers' });
  });

  it('rejects a wrong key, a changed body and a changed id', () => {
    const headers = sign(key, 'evt_1', body, now);
    const wrong = { ok: false, reason: 'wrong_signature' };
    expect(verify([otherKey], headers, body, now)).toEqual(wrong);
    expect(verify([key], headers, Buffer.from('{"order":1}'), now)).toEqual(wrong);
    expect(verify([key], { ...headers, 'webhook-id': 'evt_2' }, body, now)).toEqual(wrong);
  });

  it('rejects malformed signatures without throwing', () => {
    const headers = sign(key, 'evt_1', body, now);
    for (const value of ['v1,', 'v1,short', 'v2,abc', 'nonsense', ' ']) {
      expect(verify([key], { ...headers, 'webhook-signature': value }, body, now).ok).toBe(false);
    }
  });

  it('allows five minutes of clock difference in both directions', () => {
    const headers = sign(key, 'evt_1', body, now);
    const stale = { ok: false, reason: 'stale_timestamp' };
    expect(verify([key], headers, body, now + 5 * minute).ok).toBe(true);
    expect(verify([key], headers, body, now - 5 * minute).ok).toBe(true);
    expect(verify([key], headers, body, now + 5 * minute + 1)).toEqual(stale);
    expect(verify([key], headers, body, now - 5 * minute - 1)).toEqual(stale);
  });

  it('accepts the old and the new key while keys are rotated', () => {
    const keys = [otherKey, key];
    expect(verify(keys, sign(key, 'evt_1', body, now), body, now).ok).toBe(true);
    expect(verify(keys, sign(otherKey, 'evt_1', body, now), body, now).ok).toBe(true);
  });

  it('accepts a header that carries several signatures', () => {
    const headers = sign(key, 'evt_1', body, now);
    const several = `${sign(otherKey, 'evt_1', body, now)['webhook-signature']} ${headers['webhook-signature']}`;
    expect(verify([key], { ...headers, 'webhook-signature': several }, body, now).ok).toBe(true);
  });

  it('rejects ids and timestamps that could make the signed text ambiguous', () => {
    const headers = sign(key, 'evt_1', body, now);
    expect(verify([key], { ...headers, 'webhook-id': 'evt.1' }, body, now)).toEqual({
      ok: false,
      reason: 'invalid_id',
    });
    expect(verify([key], { ...headers, 'webhook-timestamp': '1e9' }, body, now)).toEqual({
      ok: false,
      reason: 'invalid_timestamp',
    });
    expect(() => sign(key, 'evt.1', body, now)).toThrow();
  });

  it('does not accept a request signed for another destination', () => {
    const headers = sign(deriveDestinationKey(key, 'demo_a'), 'evt_1', body, now);
    expect(verify([deriveDestinationKey(key, 'demo_a')], headers, body, now).ok).toBe(true);
    expect(verify([deriveDestinationKey(key, 'demo_b')], headers, body, now).ok).toBe(false);
  });

  it('keeps control requests and deliveries apart', () => {
    const headers = sign(deriveDestinationKey(key, 'demo_a'), 'evt_1', body, now);
    expect(verify([deriveControlKey(key, 'demo_a')], headers, body, now).ok).toBe(false);
  });

  it('reads several secrets from one setting', () => {
    const list = [key, otherKey].map((secret) => `whsec_${secret.toString('base64')}`).join(', ');
    expect(decodeSecrets(list)).toEqual([key, otherKey]);
    expect(() => decodeSecrets('')).toThrow();
  });

  it('refuses secrets that are too short', () => {
    expect(() => decodeSecret('whsec_c2hvcnQ=')).toThrow();
  });
});
