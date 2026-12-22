import { beforeEach, describe, expect, it } from 'vitest';
import type { DeliveryState, WaitingList } from '../src/index.ts';

const start = 1_800_000_000_000;
const destinationId = 'demo_a';

type Subject = { state: DeliveryState; waiting: WaitingList };

export function describeWaitingListContract(
  name: string,
  create: () => Subject | Promise<Subject>,
): void {
  describe(`WaitingList contract: ${name}`, () => {
    let state: DeliveryState;
    let waiting: WaitingList;

    beforeEach(async () => {
      ({ state, waiting } = await create());
      await state.stop(destinationId, start);
    });

    const park = async (count: number, id = destinationId) => {
      for (let index = 1; index <= count; index += 1) {
        const ref = { destinationId: id, eventId: `evt_${String(index)}` };
        expect(await state.claim(ref, start + index)).toEqual({ kind: 'parked' });
      }
    };

    const failProbe = async (eventId: string, now: number) => {
      const version = async () => (await state.getDestination(destinationId)).version;
      await state.startPortion(destinationId, await version(), [eventId], now);
      const claim = await state.claim({ destinationId, eventId }, now);
      if (claim.kind !== 'claimed') {
        throw new Error(`${eventId} was not claimed: ${claim.kind}`);
      }
      await state.finish(
        { destinationId, eventId },
        {
          leaseNumber: claim.leaseNumber,
          outcome: { kind: 'retry', overloaded: false, retryAfterMs: null },
          now,
          random: 0,
        },
      );
    };

    it('finds nothing when nothing waits', async () => {
      expect(await waiting.pick(destinationId, 5, 'drain')).toEqual([]);
      expect(await waiting.pick(destinationId, 1, 'probe')).toEqual([]);
    });

    it('takes half of a portion from the oldest and half from the newest', async () => {
      await park(12);
      expect(new Set(await waiting.pick(destinationId, 5, 'drain'))).toEqual(
        new Set(['evt_1', 'evt_2', 'evt_3', 'evt_11', 'evt_12']),
      );
      expect(await waiting.pick(destinationId, 1, 'drain')).toEqual(['evt_1']);
    });

    it('takes every message once when few are left', async () => {
      await park(4);
      const picked = await waiting.pick(destinationId, 5, 'drain');
      expect(picked.toSorted()).toEqual(['evt_1', 'evt_2', 'evt_3', 'evt_4']);
    });

    it('probes with the message that was not probed for the longest time', async () => {
      await park(3);
      await state.resume(destinationId, start);
      const { version } = await state.getDestination(destinationId);
      await state.applyHealth(destinationId, version, true, start);
      expect(await waiting.pick(destinationId, 1, 'probe')).toEqual(['evt_1']);
      await failProbe('evt_1', start + 1_000);
      expect(await waiting.pick(destinationId, 3, 'probe')).toEqual(['evt_2', 'evt_3', 'evt_1']);
      await failProbe('evt_2', start + 2_000);
      expect(await waiting.pick(destinationId, 3, 'probe')).toEqual(['evt_3', 'evt_1', 'evt_2']);
    });

    it('sees only waiting messages of one destination', async () => {
      await state.stop('demo_b', start);
      await park(1, 'demo_b');
      await state.claim({ destinationId: 'demo_c', eventId: 'evt_1' }, start);
      expect(await waiting.pick(destinationId, 5, 'drain')).toEqual([]);
      expect(await waiting.pick('demo_b', 5, 'drain')).toEqual(['evt_1']);
      expect(await waiting.pick('demo_c', 5, 'drain')).toEqual([]);
    });
  });
}
