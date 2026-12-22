import { beforeEach, describe, expect, it } from 'vitest';
import type { DeliveryOutcome, DeliveryState, MessageRef, OverdueMessages } from '../src/index.ts';
import { settings } from '../src/index.ts';

const start = 1_800_000_000_000;
const destinationId = 'demo_a';
const failure: DeliveryOutcome = { kind: 'retry', overloaded: false, retryAfterMs: null };

type Subject = {
  state: DeliveryState;
  overdue: OverdueMessages;
  store: (ref: MessageRef, now: number) => Promise<unknown>;
};

export function describeOverdueMessagesContract(
  name: string,
  create: () => Subject | Promise<Subject>,
): void {
  describe(`OverdueMessages contract: ${name}`, () => {
    let subject: Subject;
    const ref = (eventId: string): MessageRef => ({ destinationId, eventId });

    beforeEach(async () => {
      subject = await create();
    });

    const takenAt = async (now: number, limit = 10) =>
      (await subject.overdue.takeStuck(now, limit)).map((message) => message.eventId);

    const claim = async (eventId: string, now: number) => {
      const result = await subject.state.claim(ref(eventId), now);
      if (result.kind !== 'claimed') {
        throw new Error(`${eventId} was not claimed: ${result.kind}`);
      }
      return result.leaseNumber;
    };

    it('takes a message that was stored but never delivered, and not too early', async () => {
      await subject.store(ref('one'), start);
      expect(await takenAt(start + settings.stuckAfterMs - 1)).toEqual([]);
      expect(await takenAt(start + settings.stuckAfterMs)).toEqual(['one']);
    });

    it('takes the same message again only after another pause', async () => {
      await subject.store(ref('one'), start);
      const first = start + settings.stuckAfterMs;
      expect(await takenAt(first)).toEqual(['one']);
      expect(await takenAt(first + settings.stuckAfterMs - 1)).toEqual([]);
      expect(await takenAt(first + settings.stuckAfterMs)).toEqual(['one']);
    });

    it('takes a retry that nobody made', async () => {
      const leaseNumber = await claim('one', start);
      await subject.state.finish(ref('one'), {
        leaseNumber,
        outcome: failure,
        now: start,
        random: 0,
      });
      const due = start + settings.retryDelaysMs[0] + settings.stuckAfterMs;
      expect(await takenAt(due - 1)).toEqual([]);
      expect(await takenAt(due)).toEqual(['one']);
    });

    it('takes a message whose worker disappeared, after the queue had its chance', async () => {
      await claim('one', start);
      const due = start + settings.leaseDurationMs + settings.abandonedAfterMs;
      expect(await takenAt(due - 1)).toEqual([]);
      expect(await takenAt(due)).toEqual(['one']);
    });

    it('leaves finished, waiting and portion messages alone', async () => {
      const leaseNumber = await claim('delivered', start);
      const outcome: DeliveryOutcome = { kind: 'success' };
      await subject.state.finish(ref('delivered'), { leaseNumber, outcome, now: start, random: 0 });
      await subject.state.stop(destinationId, start);
      await subject.state.claim(ref('waiting'), start);
      await subject.state.claim(ref('portion'), start);
      await subject.state.resume(destinationId, start);
      const version = async () => (await subject.state.getDestination(destinationId)).version;
      await subject.state.applyHealth(destinationId, await version(), true, start);
      await subject.state.startPortion(destinationId, await version(), ['portion'], start);
      expect((await subject.state.getMessage(ref('portion')))?.status).toBe('queued');
      expect(await takenAt(start + settings.maxWaitingMs)).toEqual([]);
    });

    it('takes the oldest first and respects the limit', async () => {
      await subject.store(ref('new'), start + 2);
      await subject.store(ref('old'), start);
      await subject.store(ref('middle'), start + 1);
      const now = start + settings.stuckAfterMs + 2;
      expect(new Set(await takenAt(now, 2))).toEqual(new Set(['old', 'middle']));
      expect(await takenAt(now, 2)).toEqual(['new']);
    });

    it('gives each message to only one of two simultaneous workers', async () => {
      for (let index = 0; index < 10; index += 1) {
        await subject.store(ref(`evt_${String(index)}`), start);
      }
      const now = start + settings.stuckAfterMs;
      const taken = (await Promise.all([takenAt(now), takenAt(now), takenAt(now)])).flat();
      expect(new Set(taken).size).toBe(taken.length);
    });

    it('lists messages that waited too long', async () => {
      await subject.state.stop(destinationId, start);
      await subject.state.claim(ref('one'), start);
      const list = async (now: number) =>
        (await subject.overdue.listExpired(now, 10)).map((message) => message.eventId);
      expect(await list(start + settings.maxWaitingMs - 1)).toEqual([]);
      expect(await list(start + settings.maxWaitingMs)).toEqual(['one']);
      await subject.state.expireWaiting(ref('one'), start + settings.maxWaitingMs);
      expect(await list(start + settings.maxWaitingMs)).toEqual([]);
    });
  });
}
