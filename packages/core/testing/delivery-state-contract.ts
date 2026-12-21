import { beforeEach, describe, expect, it } from 'vitest';
import type { DeliveryOutcome, DeliveryState, MessageRef } from '../src/index.ts';
import { maxAttempts, settings } from '../src/index.ts';

const start = 1_800_000_000_000;
const minute = 60_000;
const success: DeliveryOutcome = { kind: 'success' };
const badData: DeliveryOutcome = { kind: 'bad_data' };
const failure: DeliveryOutcome = { kind: 'retry', overloaded: false, retryAfterMs: null };
const overloaded: DeliveryOutcome = { kind: 'retry', overloaded: true, retryAfterMs: null };

export function describeDeliveryStateContract(
  name: string,
  create: () => DeliveryState | Promise<DeliveryState>,
): void {
  describe(`DeliveryState contract: ${name}`, () => {
    let state: DeliveryState;
    const destinationId = 'demo_a';
    const ref = (eventId: string, id = destinationId): MessageRef => ({
      destinationId: id,
      eventId,
    });

    beforeEach(async () => {
      state = await create();
    });

    const claimed = async (message: MessageRef, now: number): Promise<number> => {
      const result = await state.claim(message, now);
      if (result.kind !== 'claimed') {
        throw new Error(`Expected ${message.eventId} to be claimed, got ${result.kind}`);
      }
      return result.leaseNumber;
    };

    const deliver = async (message: MessageRef, outcome: DeliveryOutcome, now: number) =>
      state.finish(message, {
        leaseNumber: await claimed(message, now),
        outcome,
        now,
        random: 0,
      });

    const statusOf = async (message: MessageRef) => (await state.getMessage(message))?.status;

    const pauseWithFailures = async (now: number) => {
      for (let index = 1; index <= settings.failureStreak; index += 1) {
        await deliver(ref(`fail_${String(index)}`), failure, now);
      }
    };

    const beginProbing = async (now: number) => {
      const { version } = await state.getDestination(destinationId);
      await state.applyHealth(destinationId, version, true, now);
    };

    const release = async (eventIds: readonly string[], now: number) => {
      const { version } = await state.getDestination(destinationId);
      return state.startPortion(destinationId, version, eventIds, now);
    };

    const park = async (eventIds: readonly string[], now: number) => {
      for (const eventId of eventIds) {
        expect(await state.claim(ref(eventId), now)).toEqual({ kind: 'parked' });
      }
    };

    it('lets only one of two simultaneous handlers claim a message', async () => {
      const results = await Promise.all([
        state.claim(ref('one'), start),
        state.claim(ref('one'), start),
      ]);
      expect(results.map((result) => result.kind).sort()).toEqual(['claimed', 'later']);
    });

    it('never delivers a finished message again', async () => {
      await deliver(ref('one'), success, start);
      expect(await state.claim(ref('one'), start + minute)).toEqual({
        kind: 'finished',
        status: 'delivered',
      });
    });

    it('ignores the result of a handler that lost its lease', async () => {
      const oldLease = await claimed(ref('one'), start);
      const later = start + settings.leaseDurationMs;
      const newLease = await claimed(ref('one'), later);
      expect(newLease).toBeGreaterThan(oldLease);
      expect(
        await state.finish(ref('one'), {
          leaseNumber: oldLease,
          outcome: failure,
          now: later,
          random: 0,
        }),
      ).toEqual({ kind: 'stale' });
      expect(await statusOf(ref('one'))).toBe('delivering');
    });

    it('does not retry before the planned time', async () => {
      const result = await deliver(ref('one'), failure, start);
      expect(result).toMatchObject({ status: 'retrying', retryAt: start + 10_000 });
      expect(await state.claim(ref('one'), start + 9_999)).toEqual({
        kind: 'later',
        at: start + 10_000,
      });
      await claimed(ref('one'), start + 10_000);
    });

    it('pauses after five different failures, not after five tries of one message', async () => {
      let now = start;
      for (let attempt = 1; attempt < maxAttempts; attempt += 1) {
        await deliver(ref('one'), failure, now);
        now += 16 * minute;
      }
      expect((await state.getDestination(destinationId)).state).toBe('open');
      for (const eventId of ['two', 'three', 'four', 'five']) {
        await deliver(ref(eventId), failure, now);
      }
      expect(await state.getDestination(destinationId)).toMatchObject({
        state: 'paused',
        reason: 'failures',
      });
      expect(await state.claim(ref('six'), now)).toEqual({ kind: 'parked' });
      expect(await statusOf(ref('six'))).toBe('waiting');
    });

    it('starts the streak again after a success', async () => {
      for (const eventId of ['one', 'two', 'three', 'four']) {
        await deliver(ref(eventId), failure, start);
      }
      await deliver(ref('good'), success, start);
      await deliver(ref('five'), failure, start);
      expect((await state.getDestination(destinationId)).state).toBe('open');
    });

    it('does not pause because of 429 responses', async () => {
      for (let index = 0; index < 10; index += 1) {
        await deliver(ref(`busy_${String(index)}`), overloaded, start);
      }
      expect((await state.getDestination(destinationId)).state).toBe('open');
    });

    it('pauses when a single message runs out of attempts and nothing else succeeds', async () => {
      let now = start;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        await deliver(ref('one'), failure, now);
        now += 16 * minute;
      }
      expect(await state.getDestination(destinationId)).toMatchObject({
        state: 'paused',
        reason: 'exhausted',
      });
      expect(await state.getMessage(ref('one'))).toMatchObject({ status: 'waiting', attempts: 0 });
    });

    it('sets a message aside when it runs out of attempts while others succeed', async () => {
      let now = start;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        await deliver(ref(`good_${String(attempt)}`), success, now);
        await deliver(ref('one'), failure, now + 1);
        now += 16 * minute;
      }
      expect(await statusOf(ref('one'))).toBe('needs_attention');
      expect((await state.getDestination(destinationId)).state).toBe('open');
    });

    it('takes back messages blamed for bad data when the whole streak was bad', async () => {
      const ids = ['one', 'two', 'three', 'four', 'five'];
      await deliver(ref('one'), badData, start);
      expect(await statusOf(ref('one'))).toBe('needs_attention');
      for (const eventId of ids.slice(1)) {
        await deliver(ref(eventId), badData, start);
      }
      expect(await state.getDestination(destinationId)).toMatchObject({
        state: 'paused',
        reason: 'bad_data_streak',
      });
      expect(await Promise.all(ids.map((eventId) => statusOf(ref(eventId))))).toEqual(
        ids.map(() => 'waiting'),
      );
      await beginProbing(start + minute);
      await release(['one'], start + minute);
      await deliver(ref('one'), badData, start + minute);
      expect(await statusOf(ref('one'))).toBe('waiting');
    });

    it('goes through probe, portions and back to open', async () => {
      await pauseWithFailures(start);
      const ids = Array.from({ length: 6 }, (_, index) => `wait_${String(index)}`);
      await park(ids, start);
      const now = start + minute;
      await beginProbing(now);
      await release(ids.slice(0, 1), now);
      expect(await state.claim(ref('wait_1'), now)).toEqual({ kind: 'parked' });
      expect(await deliver(ref('wait_0'), success, now)).toMatchObject({ runRecovery: true });
      expect((await state.getDestination(destinationId)).state).toBe('draining');
      expect(await state.claim(ref('fresh'), now)).toEqual({ kind: 'parked' });
      await release(ids.slice(1), now);
      for (const eventId of ids.slice(1, 5)) {
        expect(await deliver(ref(eventId), success, now)).toMatchObject({ runRecovery: false });
      }
      expect(await deliver(ref('wait_5'), success, now)).toMatchObject({ runRecovery: true });
      await release([], now);
      expect((await state.getDestination(destinationId)).state).toBe('open');
    });

    it('returns to pause after two failed probes without spending attempts', async () => {
      await pauseWithFailures(start);
      await park(['one', 'two'], start);
      const now = start + minute;
      await beginProbing(now);
      await release(['one'], now);
      expect(await deliver(ref('one'), failure, now)).toMatchObject({ runRecovery: true });
      await release(['two'], now);
      await deliver(ref('two'), failure, now);
      expect(await state.getDestination(destinationId)).toMatchObject({
        state: 'paused',
        nextCheckAt: now + minute,
        probeRound: 1,
      });
      expect(await state.getMessage(ref('two'))).toMatchObject({ status: 'waiting', attempts: 0 });
    });

    it('pauses again when a whole portion fails', async () => {
      await pauseWithFailures(start);
      await park(['one', 'two', 'three'], start);
      await beginProbing(start + minute);
      await release(['one'], start + minute);
      await deliver(ref('one'), success, start + minute);
      await release(['two', 'three'], start + minute);
      await deliver(ref('two'), failure, start + minute);
      await deliver(ref('three'), failure, start + minute);
      expect(await state.getDestination(destinationId)).toMatchObject({
        state: 'paused',
        reason: 'portion_failed',
      });
    });

    it('returns unfinished messages when a portion is closed', async () => {
      await pauseWithFailures(start);
      await park(['one'], start);
      await beginProbing(start + minute);
      await release(['one'], start + minute);
      expect(await statusOf(ref('one'))).toBe('queued');
      const now = start + minute + settings.portionDeadlineMs;
      const { version } = await state.getDestination(destinationId);
      await state.closePortion(destinationId, version, now);
      expect(await statusOf(ref('one'))).toBe('waiting');
      expect((await state.getDestination(destinationId)).portion).toBeNull();
    });

    it('accepts only one of two changes made from the same version', async () => {
      await pauseWithFailures(start);
      const { version } = await state.getDestination(destinationId);
      const results = await Promise.all([
        state.applyHealth(destinationId, version, true, start + minute),
        state.applyHealth(destinationId, version, true, start + minute),
      ]);
      expect(results.map((result) => result.kind).sort()).toEqual(['changed', 'conflict']);
    });

    it('gives the recovery lock to one owner until it expires', async () => {
      expect(await state.lock(destinationId, 'a', start)).toBe(true);
      expect(await state.lock(destinationId, 'b', start)).toBe(false);
      await state.unlock(destinationId, 'b');
      expect(await state.lock(destinationId, 'b', start)).toBe(false);
      expect(await state.lock(destinationId, 'b', start + settings.recoveryLockMs)).toBe(true);
      await state.unlock(destinationId, 'b');
      expect(await state.lock(destinationId, 'a', start + settings.recoveryLockMs)).toBe(true);
    });

    it('stops on 410 and continues only after a manual resume', async () => {
      await deliver(ref('one'), { kind: 'gone' }, start);
      expect(await state.getDestination(destinationId)).toMatchObject({
        state: 'stopped',
        reason: 'gone',
      });
      expect(await statusOf(ref('one'))).toBe('waiting');
      expect(await state.claim(ref('two'), start)).toEqual({ kind: 'parked' });
      expect(await state.listActive(start + minute)).toEqual([]);
      await state.resume(destinationId, start + minute);
      expect(await state.listActive(start + minute)).toEqual([destinationId]);
    });

    it('returns the rest of a portion to waiting when delivery stops in the middle', async () => {
      await pauseWithFailures(start);
      await park(['one', 'two', 'three'], start);
      const now = start + minute;
      await beginProbing(now);
      await release(['one'], now);
      await deliver(ref('one'), success, now);
      await release(['two', 'three'], now);
      expect(await statusOf(ref('three'))).toBe('queued');
      await deliver(ref('two'), { kind: 'gone' }, now);
      expect(await statusOf(ref('two'))).toBe('waiting');
      expect(await statusOf(ref('three'))).toBe('waiting');
    });

    it('gives up waiting after three days and lets a person send again', async () => {
      await state.stop(destinationId, start);
      await park(['one'], start);
      expect(await state.expireWaiting(ref('one'), start + settings.maxWaitingMs - 1)).toBe(false);
      expect(await state.expireWaiting(ref('one'), start + settings.maxWaitingMs)).toBe(true);
      expect(await statusOf(ref('one'))).toBe('needs_attention');
      expect(await state.resend(ref('one'))).toBe(true);
      expect(await state.getMessage(ref('one'))).toMatchObject({
        status: 'queued',
        firstWaitingAt: null,
      });
      expect(await state.resend(ref('one'))).toBe(false);
    });

    it('keeps destinations independent', async () => {
      await pauseWithFailures(start);
      expect((await state.claim(ref('one', 'demo_b'), start)).kind).toBe('claimed');
      expect(await state.listActive(start)).toEqual([destinationId]);
    });
  });
}
