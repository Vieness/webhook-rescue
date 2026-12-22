import { createHmac, timingSafeEqual } from 'node:crypto';
import { settings } from './settings.ts';

export type SignedHeaders = {
  'webhook-id': string;
  'webhook-timestamp': string;
  'webhook-signature': string;
};

export type VerificationFailure =
  'missing_headers' | 'invalid_id' | 'invalid_timestamp' | 'stale_timestamp' | 'wrong_signature';

export type VerificationResult =
  { ok: true; id: string } | { ok: false; reason: VerificationFailure };

const secretPrefix = 'whsec_';
const signatureVersion = 'v1';
const idPattern = /^[A-Za-z0-9_-]{1,128}$/;
const timestampPattern = /^\d{1,12}$/;

export function decodeSecret(secret: string): Buffer {
  const encoded = secret.startsWith(secretPrefix) ? secret.slice(secretPrefix.length) : secret;
  const key = Buffer.from(encoded, 'base64');
  if (key.length < 24 || key.length > 64) {
    throw new Error('Webhook secret must be 24 to 64 bytes of base64');
  }
  return key;
}

export function decodeSecrets(list: string): readonly Buffer[] {
  return list.split(',').map((secret) => decodeSecret(secret.trim()));
}

export function deriveControlKey(masterKey: Uint8Array, destinationId: string): Buffer {
  return createHmac('sha256', masterKey).update(`webhook-rescue/control/${destinationId}`).digest();
}

export function deriveDestinationKey(masterKey: Uint8Array, destinationId: string): Buffer {
  return createHmac('sha256', masterKey)
    .update(`webhook-rescue/destination/${destinationId}`)
    .digest();
}

function computeSignature(key: Uint8Array, id: string, timestamp: string, body: Uint8Array) {
  return createHmac('sha256', key).update(`${id}.${timestamp}.`).update(body).digest();
}

export function isValidEventId(id: string): boolean {
  return idPattern.test(id);
}

export function sign(key: Uint8Array, id: string, body: Uint8Array, nowMs: number): SignedHeaders {
  if (!isValidEventId(id)) {
    throw new Error('Webhook id contains unsupported characters');
  }
  const timestamp = String(Math.floor(nowMs / 1000));
  const signature = computeSignature(key, id, timestamp, body).toString('base64');
  return {
    'webhook-id': id,
    'webhook-timestamp': timestamp,
    'webhook-signature': `${signatureVersion},${signature}`,
  };
}

export function verify(
  keys: readonly Uint8Array[],
  headers: Partial<SignedHeaders>,
  body: Uint8Array,
  nowMs: number,
): VerificationResult {
  const id = headers['webhook-id'];
  const timestamp = headers['webhook-timestamp'];
  const signatures = headers['webhook-signature'];
  if (!id || !timestamp || !signatures) {
    return { ok: false, reason: 'missing_headers' };
  }
  if (!isValidEventId(id)) {
    return { ok: false, reason: 'invalid_id' };
  }
  if (!timestampPattern.test(timestamp)) {
    return { ok: false, reason: 'invalid_timestamp' };
  }
  if (Math.abs(nowMs - Number(timestamp) * 1000) > settings.timestampToleranceMs) {
    return { ok: false, reason: 'stale_timestamp' };
  }
  const received = signatures
    .split(' ')
    .filter((entry) => entry.startsWith(`${signatureVersion},`))
    .map((entry) => Buffer.from(entry.slice(signatureVersion.length + 1), 'base64'));
  const matches = keys.some((key) => {
    const expected = computeSignature(key, id, timestamp, body);
    return received.some(
      (candidate) => candidate.length === expected.length && timingSafeEqual(candidate, expected),
    );
  });
  return matches ? { ok: true, id } : { ok: false, reason: 'wrong_signature' };
}
