import { beforeEach, describe, expect, it } from 'vitest';
import type { IncomingWebhook, Payload, QueueItem, ReceiveDependencies } from '../src/index.ts';
import { deriveDestinationKey, receiveWebhook, settings, sign } from '../src/index.ts';

const now = 1_800_000_000_000;
const masterKey = Buffer.alloc(32, 1);
const body = Buffer.from('{"item":"Mug"}');

describe('receiveWebhook', () => {
  let calls: string[];
  let stored: Map<string, Payload>;
  let sent: QueueItem[];
  let queueWorks: boolean;
  let dependencies: ReceiveDependencies;

  beforeEach(() => {
    calls = [];
    stored = new Map();
    sent = [];
    queueWorks = true;
    dependencies = {
      masterKeys: [masterKey],
      whenQueueFails: 'accept',
      now: () => now,
      payloads: {
        putIfAbsent: (ref, payload) => {
          calls.push('store');
          const exists = stored.has(ref.eventId);
          if (!exists) {
            stored.set(ref.eventId, payload);
          }
          return Promise.resolve(exists ? 'exists' : 'stored');
        },
        get: (ref) => Promise.resolve(stored.get(ref.eventId) ?? null),
      },
      queue: {
        send: (item) => {
          calls.push('queue');
          if (!queueWorks) {
            return Promise.reject(new Error('queue is down'));
          }
          sent.push(item);
          return Promise.resolve();
        },
      },
    };
  });

  const webhook = (source = 'demo_a', content: Uint8Array = body): IncomingWebhook => ({
    source,
    contentType: 'application/json',
    body: content,
    headers: sign(deriveDestinationKey(masterKey, source), 'evt_1', content, now),
  });

  it('stores the original before it queues the message', async () => {
    expect(await receiveWebhook(webhook(), dependencies)).toEqual({
      kind: 'accepted',
      eventId: 'evt_1',
      duplicate: false,
      queued: true,
    });
    expect(calls).toEqual(['store', 'queue']);
    expect(stored.get('evt_1')).toEqual({ body, contentType: 'application/json' });
    expect(sent).toEqual([{ destinationId: 'demo_a', eventId: 'evt_1', kind: 'normal' }]);
  });

  it('queues a repeated message again, because the first try may have failed halfway', async () => {
    await receiveWebhook(webhook(), dependencies);
    expect(await receiveWebhook(webhook(), dependencies)).toMatchObject({
      kind: 'accepted',
      duplicate: true,
    });
    expect(sent).toHaveLength(2);
  });

  it('touches nothing when it refuses a request', async () => {
    const changed = { ...webhook(), body: Buffer.from('{"item":"Cup"}') };
    expect(await receiveWebhook(changed, dependencies)).toEqual({
      kind: 'refused',
      reason: 'wrong_signature',
    });
    expect(await receiveWebhook({ ...webhook(), headers: {} }, dependencies)).toEqual({
      kind: 'refused',
      reason: 'missing_headers',
    });
    expect(await receiveWebhook({ ...webhook(), source: 'demo_b' }, dependencies)).toMatchObject({
      kind: 'refused',
    });
    expect(calls).toEqual([]);
  });

  it('knows only demo sources', async () => {
    for (const source of ['shopify_a', 'demo_', 'demo_a.b', '']) {
      expect(await receiveWebhook({ ...webhook(), source }, dependencies)).toEqual({
        kind: 'unknown_source',
      });
    }
    expect(calls).toEqual([]);
  });

  it('refuses large bodies', async () => {
    const large = webhook('demo_a', Buffer.alloc(settings.maxBodyBytes + 1));
    expect(await receiveWebhook(large, dependencies)).toEqual({ kind: 'too_large' });
    expect(calls).toEqual([]);
  });

  it('accepts a stored message without a queue only where something will find it later', async () => {
    queueWorks = false;
    expect(await receiveWebhook(webhook(), dependencies)).toMatchObject({
      kind: 'accepted',
      queued: false,
    });
    await expect(
      receiveWebhook(webhook(), { ...dependencies, whenQueueFails: 'throw' }),
    ).rejects.toThrow('queue is down');
  });

  it('does not accept a message it could not store', async () => {
    dependencies.payloads.putIfAbsent = () => Promise.reject(new Error('database is down'));
    await expect(receiveWebhook(webhook(), dependencies)).rejects.toThrow('database is down');
    expect(sent).toEqual([]);
  });
});
