import { beforeEach, describe, expect, it } from 'vitest';
import type {
  DeliverDependencies,
  DeliveryReport,
  DeliveryResponse,
  OutgoingRequest,
  Payload,
  QueueItem,
} from '../src/index.ts';
import { deliver, deriveDestinationKey, settings, verify } from '../src/index.ts';
import { MemoryDeliveryState } from '../testing/index.ts';

const signingKey = Buffer.alloc(32, 1);
const ref = { destinationId: 'demo_a', eventId: 'evt_1' };
const payload: Payload = {
  body: Buffer.from('{ "item": "Mug" }'),
  contentType: 'application/json',
};

const answer = (status: number): DeliveryResponse => ({
  kind: 'response',
  status,
  retryAfter: null,
});

describe('deliver', () => {
  let now: number;
  let response: DeliveryResponse;
  let duringRequest: () => Promise<void>;
  let requests: OutgoingRequest[];
  let queued: { item: QueueItem; delayMs: number }[];
  let reports: DeliveryReport[];
  let recovered: string[];
  let stored: Payload | null;
  let state: MemoryDeliveryState;
  let dependencies: DeliverDependencies;

  beforeEach(() => {
    now = 1_800_000_000_000;
    response = answer(201);
    duringRequest = () => Promise.resolve();
    requests = [];
    queued = [];
    reports = [];
    recovered = [];
    stored = payload;
    state = new MemoryDeliveryState();
    dependencies = {
      signingKey,
      state,
      payloads: { get: () => Promise.resolve(stored) },
      queue: {
        send: (item, delayMs) => {
          queued.push({ item, delayMs });
          return Promise.resolve();
        },
      },
      sender: {
        send: async (request) => {
          requests.push(request);
          await duringRequest();
          return response;
        },
      },
      now: () => now,
      random: () => 0,
      recoverDestination: (destinationId) => {
        recovered.push(destinationId);
        return Promise.resolve();
      },
      report: (_ref, report) => {
        reports.push(report);
      },
    };
  });

  const status = async () => (await state.getMessage(ref))?.status;

  it('sends the original bytes with a fresh signature and records the success', async () => {
    expect(await deliver(ref, dependencies)).toEqual({ kind: 'done' });
    expect(await status()).toBe('delivered');
    expect(queued).toEqual([]);
    const [request] = requests;
    expect(request).toMatchObject({ destinationId: 'demo_a', body: payload.body });
    expect(request?.headers['content-type']).toBe('application/json');
    const keys = [deriveDestinationKey(signingKey, 'demo_a')];
    expect(verify(keys, request?.headers ?? {}, payload.body, now)).toEqual({
      ok: true,
      id: 'evt_1',
    });
  });

  it('does not send a delivered message again', async () => {
    await deliver(ref, dependencies);
    expect(await deliver(ref, dependencies)).toEqual({ kind: 'done' });
    expect(requests).toHaveLength(1);
    expect(reports[1]).toEqual({
      kind: 'skipped',
      claim: { kind: 'finished', status: 'delivered' },
    });
  });

  it('plans a retry with the same id after a failure', async () => {
    response = answer(500);
    expect(await deliver(ref, dependencies)).toEqual({ kind: 'done' });
    expect(await status()).toBe('retrying');
    expect(queued).toEqual([
      { item: { ...ref, kind: 'retry' }, delayMs: settings.retryDelaysMs[0] },
    ]);
  });

  it('returns a message that came too early until its time', async () => {
    response = answer(500);
    await deliver(ref, dependencies);
    now += 4_000;
    expect(await deliver(ref, dependencies)).toEqual({
      kind: 'return',
      delayMs: settings.retryDelaysMs[0] - 4_000,
    });
    expect(requests).toHaveLength(1);
  });

  it('returns a message that another worker is delivering', async () => {
    await state.claim(ref, now);
    expect(await deliver(ref, dependencies)).toEqual({
      kind: 'return',
      delayMs: settings.leaseDurationMs,
    });
    expect(requests).toEqual([]);
  });

  it('sends bad data to a person instead of retrying it', async () => {
    response = answer(422);
    expect(await deliver(ref, dependencies)).toEqual({ kind: 'done' });
    expect(await status()).toBe('needs_attention');
    expect(queued).toEqual([]);
  });

  it('parks messages without sending them while delivery is stopped', async () => {
    await state.stop('demo_a', now);
    expect(await deliver(ref, dependencies)).toEqual({ kind: 'done' });
    expect(await status()).toBe('waiting');
    expect(requests).toEqual([]);
  });

  it('starts recovery only when a portion is finished', async () => {
    await deliver({ ...ref, eventId: 'evt_0' }, dependencies);
    expect(recovered).toEqual([]);
    await state.stop('demo_a', now);
    await deliver(ref, dependencies);
    await state.resume('demo_a', now);
    const version = async () => (await state.getDestination('demo_a')).version;
    await state.applyHealth('demo_a', await version(), true, now);
    await state.startPortion('demo_a', await version(), ['evt_1'], now);
    await deliver(ref, dependencies);
    expect(await status()).toBe('delivered');
    expect(recovered).toEqual(['demo_a']);
  });

  it('records nothing when another worker took the message during a long request', async () => {
    response = answer(500);
    duringRequest = async () => {
      now += settings.leaseDurationMs + 1;
      expect((await state.claim(ref, now)).kind).toBe('claimed');
    };
    expect(await deliver(ref, dependencies)).toEqual({ kind: 'done' });
    expect(await status()).toBe('delivering');
    expect(queued).toEqual([]);
    expect(reports).toMatchObject([{ kind: 'attempted', result: { kind: 'stale' } }]);
  });

  it('fails instead of losing the message when the original or the queue is unavailable', async () => {
    stored = null;
    await expect(deliver(ref, dependencies)).rejects.toThrow('missing');
    stored = payload;
    now += settings.leaseDurationMs + 1;
    response = answer(500);
    dependencies.queue.send = () => Promise.reject(new Error('queue is down'));
    await expect(deliver(ref, dependencies)).rejects.toThrow('queue is down');
    expect(await status()).toBe('retrying');
  });
});
