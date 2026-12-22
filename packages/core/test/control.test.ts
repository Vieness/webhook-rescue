import { beforeEach, describe, expect, it } from 'vitest';
import type { ControlDependencies, QueueItem } from '../src/index.ts';
import {
  authorizeControl,
  control,
  deriveControlKey,
  deriveDestinationKey,
  nextRecoveryAction,
  sign,
} from '../src/index.ts';
import { MemoryDeliveryState } from '../testing/index.ts';

const now = 1_800_000_000_000;
const id = 'demo_a';
const ref = { destinationId: id, eventId: 'evt_1' };

describe('authorizeControl', () => {
  const masterKey = Buffer.alloc(32, 1);
  const body = Buffer.from('{"action":"stop"}');
  const authorize = (key: Uint8Array, destinationId = id, sent = body) =>
    authorizeControl(
      { destinationId, headers: sign(key, 'control', body, now), body: sent },
      [masterKey],
      now,
    );

  it('accepts only the control key of this destination', () => {
    expect(authorize(deriveControlKey(masterKey, id))).toEqual({ ok: true });
    expect(authorize(deriveControlKey(masterKey, 'demo_b')).ok).toBe(false);
    expect(authorize(deriveDestinationKey(masterKey, id)).ok).toBe(false);
  });

  it('does not let a signature be used for another action', () => {
    const key = deriveControlKey(masterKey, id);
    expect(authorize(key, id, Buffer.from('{"action":"resume"}')).ok).toBe(false);
    expect(authorize(key, id, Buffer.alloc(0)).ok).toBe(false);
  });

  it('does not know other sources', () => {
    expect(authorize(deriveControlKey(masterKey, 'shopify_a'), 'shopify_a')).toEqual({
      ok: false,
      reason: 'unknown_destination',
    });
  });
});

describe('control', () => {
  let state: MemoryDeliveryState;
  let sent: QueueItem[];
  let dependencies: ControlDependencies;

  beforeEach(() => {
    state = new MemoryDeliveryState();
    sent = [];
    dependencies = {
      state,
      queue: {
        send: (item) => {
          sent.push(item);
          return Promise.resolve();
        },
      },
      now: () => now,
    };
  });

  const rejectOrder = async () => {
    const claim = await state.claim(ref, now);
    if (claim.kind !== 'claimed') {
      throw new Error(claim.kind);
    }
    const { leaseNumber } = claim;
    await state.finish(ref, { leaseNumber, outcome: { kind: 'bad_data' }, now, random: 0 });
  };

  it('stops delivery until a person resumes it', async () => {
    expect(await control(id, { action: 'stop' }, dependencies)).toEqual({
      kind: 'applied',
      state: 'stopped',
    });
    expect((await state.claim(ref, now)).kind).toBe('parked');
    expect(nextRecoveryAction(await state.getDestination(id), now).kind).toBe('none');
    expect(await control(id, { action: 'resume' }, dependencies)).toMatchObject({
      state: 'paused',
    });
    expect(nextRecoveryAction(await state.getDestination(id), now).kind).toBe('check_health');
  });

  it('checks a paused destination without waiting', async () => {
    await state.stop(id, now);
    await state.resume(id, now);
    const { version } = await state.getDestination(id);
    await state.applyHealth(id, version, false, now);
    expect(nextRecoveryAction(await state.getDestination(id), now).kind).toBe('none');
    await control(id, { action: 'check' }, dependencies);
    expect(nextRecoveryAction(await state.getDestination(id), now).kind).toBe('check_health');
  });

  it('sends a message again only when it needs attention', async () => {
    const resend = { action: 'resend', eventId: 'evt_1' } as const;
    expect(await control(id, resend, dependencies)).toEqual({ kind: 'nothing_to_resend' });
    await rejectOrder();
    expect(await control(id, resend, dependencies)).toEqual({ kind: 'resent', queued: true });
    expect(sent).toEqual([{ ...ref, kind: 'normal' }]);
    expect(await control(id, resend, dependencies)).toEqual({ kind: 'nothing_to_resend' });
    expect(sent).toHaveLength(1);
  });

  it('keeps a resent message when the queue is down', async () => {
    await rejectOrder();
    dependencies.queue = { send: () => Promise.reject(new Error('queue is down')) };
    expect(await control(id, { action: 'resend', eventId: 'evt_1' }, dependencies)).toEqual({
      kind: 'resent',
      queued: false,
    });
    expect((await state.getMessage(ref))?.status).toBe('queued');
  });
});
