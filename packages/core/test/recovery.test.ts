import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { settings } from '../src/index.ts';
import type { HandlerFault, OrderKind, ShopMode } from './support/world.ts';
import { World } from './support/world.ts';

const minute = 60_000;
const hour = 60 * minute;

const handlerFaults = fc.array(
  fc.constantFrom<HandlerFault>(
    'none',
    'duplicate',
    'crash_before_send',
    'crash_after_send',
    'crash_after_finish',
    'hang',
  ),
  { maxLength: 30 },
);
const recoveryCrashes = fc.array(fc.boolean(), { maxLength: 5 });
const pauseBetweenSteps = fc.integer({ min: 0, max: 20 * minute });

const acceptGood = async (world: World, arrivals: readonly number[]) => {
  for (const delay of arrivals) {
    world.accept('good');
    await world.advance(delay);
  }
};

const unfinishedGood = (world: World) =>
  world.withStatusOtherThan('delivered').filter((entry) => entry.includes('good'));

describe('recovery', () => {
  it('delivers twenty orders by itself after the shop comes back', async () => {
    const world = new World([], []);
    world.mode = 'down';
    await acceptGood(world, Array<number>(20).fill(1000));
    await world.advance(10 * minute);
    expect((await world.state.getDestination('demo_a')).state).toBe('paused');
    world.mode = 'ok';
    await world.advance(2 * minute);
    expect(world.withStatusOtherThan('delivered')).toEqual([]);
    expect((await world.state.getDestination('demo_a')).state).toBe('open');
  });

  it('delivers three orders by itself after an hour of downtime', async () => {
    const world = new World([], []);
    world.mode = 'down';
    await acceptGood(world, [1000, 1000, 1000]);
    await world.advance(hour);
    world.mode = 'ok';
    await world.advance(2 * minute);
    expect(world.withStatusOtherThan('delivered')).toEqual([]);
  });

  it('keeps one broken shop away from another destination', async () => {
    const world = new World([], []);
    world.mode = 'down';
    await acceptGood(world, Array<number>(6).fill(0));
    await world.advance(minute);
    world.mode = 'ok';
    world.accept('good', 'demo_b');
    await world.advance(0);
    expect(world.processed).toEqual(new Set(['evt_6']));
  });

  it('delivers orders that the queue lost', async () => {
    const world = new World([], []);
    world.accept('good');
    world.accept('good');
    world.loseQueue();
    await world.advance(settings.stuckAfterMs - 1);
    expect(world.processed.size).toBe(0);
    await world.advance(minute + 1);
    expect(world.withStatusOtherThan('delivered')).toEqual([]);
  });

  it.each<ShopMode>(['down', 'broken', 'missing', 'rejecting'])(
    'pauses again when the shop becomes %s in the middle of a portion',
    async (mode) => {
      const world = new World([], []);
      world.mode = 'down';
      await acceptGood(world, Array<number>(60).fill(1000));
      world.breakShopAfter(10, mode);
      world.mode = 'ok';
      await world.advance(3 * minute);
      expect((await world.state.getDestination('demo_a')).state).toBe('paused');
      expect(world.processed.size).toBe(10);
      world.mode = 'ok';
      await world.advance(5 * minute);
      expect(world.violations).toEqual([]);
      expect(world.withStatusOtherThan('delivered')).toEqual([]);
    },
  );

  it.each<OrderKind>(['poison', 'invalid'])(
    'delivers good orders although the first probe is %s',
    async (kind) => {
      const world = new World([], []);
      world.mode = 'down';
      world.accept(kind);
      await acceptGood(world, Array<number>(7).fill(1000));
      await world.advance(10 * minute);
      world.mode = 'ok';
      await world.advance(2 * minute);
      expect(unfinishedGood(world)).toEqual([]);
    },
  );

  it('delays a new order by a quarter of an hour at most when only a poison order waits', async () => {
    for (let extra = 0; extra < 20; extra += 1) {
      const world = new World([], []);
      world.accept('poison');
      await world.advance(3 * hour + extra * minute);
      expect((await world.state.getDestination('demo_a')).state).toBe('paused');
      world.accept('good');
      await world.advance(16 * minute);
      expect(unfinishedGood(world)).toEqual([]);
    }
  });

  it('delivers good orders without help when bad orders are among them', async () => {
    await fc.assert(
      fc.property(
        fc.constantFrom<ShopMode>('down', 'broken', 'missing', 'busy'),
        fc.array(
          fc.tuple(
            fc.constantFrom<OrderKind>('good', 'good', 'invalid', 'poison'),
            fc.integer({ min: 0, max: 5 * minute }),
          ),
          { minLength: 1, maxLength: 30 },
        ),
        fc.integer({ min: 0, max: 3 * hour }),
        async (mode, orders, rest) => {
          const world = new World([], []);
          world.mode = mode;
          for (const [kind, wait] of orders) {
            world.accept(kind);
            await world.advance(wait);
          }
          await world.advance(rest);
          world.mode = 'ok';
          await world.advance(12 * hour);
          expect(world.violations).toEqual([]);
          expect(unfinishedGood(world)).toEqual([]);
        },
      ),
      { numRuns: 150 },
    );
  });

  it('delivers every good order without help after any single outage', async () => {
    await fc.assert(
      fc.property(
        fc.constantFrom<ShopMode>('down', 'broken', 'missing', 'losing', 'busy'),
        fc.array(pauseBetweenSteps, { maxLength: 5 }),
        fc.array(pauseBetweenSteps, { minLength: 1, maxLength: 25 }),
        fc.integer({ min: 0, max: 6 * hour }),
        handlerFaults,
        recoveryCrashes,
        async (mode, before, during, rest, faults, crashes) => {
          const world = new World(faults, crashes);
          await acceptGood(world, before);
          world.mode = mode;
          await acceptGood(world, during);
          await world.advance(rest);
          world.mode = 'ok';
          await world.advance(3 * hour);
          expect(world.violations).toEqual([]);
          expect(world.withStatusOtherThan('delivered')).toEqual([]);
        },
      ),
      { numRuns: 150 },
    );
  });

  it('delivers good orders without help after a release that rejected all of them', async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 5, max: 30 }),
        fc.integer({ min: 0, max: 6 * hour }),
        async (count, rest) => {
          const world = new World([], []);
          world.mode = 'rejecting';
          await acceptGood(world, Array<number>(count).fill(1000));
          await world.advance(rest);
          world.mode = 'ok';
          await world.advance(hour);
          expect(world.violations).toEqual([]);
          expect(world.withStatusOtherThan('delivered')).toEqual([]);
        },
      ),
      { numRuns: 50 },
    );
  });

  it('never loses an order, whatever breaks', async () => {
    type Step = { mode: ShopMode; order: OrderKind; wait: number; losesQueue: boolean };
    const step: fc.Arbitrary<Step> = fc.record({
      mode: fc.constantFrom<ShopMode>(
        'ok',
        'down',
        'broken',
        'missing',
        'rejecting',
        'losing',
        'busy',
      ),
      order: fc.constantFrom<OrderKind>('good', 'good', 'good', 'invalid', 'poison'),
      wait: pauseBetweenSteps,
      losesQueue: fc.boolean(),
    });
    await fc.assert(
      fc.property(
        fc.array(step, { minLength: 1, maxLength: 40 }),
        handlerFaults,
        recoveryCrashes,
        async (steps, faults, crashes) => {
          const world = new World(faults, crashes);
          for (const { mode, order, wait, losesQueue } of steps) {
            world.mode = mode;
            world.accept(order);
            if (losesQueue) {
              world.loseQueue();
            }
            await world.advance(wait);
            if (losesQueue) {
              world.loseQueue();
            }
          }
          world.mode = 'ok';
          world.accept('good');
          await world.advance(5 * hour);
          await world.resendAll();
          world.accept('good');
          await world.advance(5 * hour);
          expect(world.violations).toEqual([]);
          const unfinished = world.withStatusOtherThan('delivered');
          expect(unfinished.filter((entry) => entry.includes('good'))).toEqual([]);
          expect(unfinished.filter((entry) => entry.includes('lost'))).toEqual([]);
        },
      ),
      { numRuns: 150 },
    );
  });
});
