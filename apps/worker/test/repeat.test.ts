import { setTimeout as sleep } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { repeat } from '../src/repeat.ts';

it('keeps repeating after a failure and never overlaps', async () => {
  let running = 0;
  let mostRunning = 0;
  let runs = 0;
  const errors: unknown[] = [];
  const repeating = repeat(
    async () => {
      runs += 1;
      running += 1;
      mostRunning = Math.max(mostRunning, running);
      await sleep(10);
      running -= 1;
      if (runs === 1) {
        throw new Error('first run failed');
      }
    },
    1,
    (error) => errors.push(error),
  );
  await vi.waitFor(() => {
    expect(runs).toBeGreaterThan(3);
  });
  await repeating.close();
  expect(running).toBe(0);
  expect(mostRunning).toBe(1);
  expect(errors).toHaveLength(1);
  const finalRuns = runs;
  await sleep(30);
  expect(runs).toBe(finalRuns);
});

it('stops at once instead of waiting for the next run', async () => {
  const repeating = repeat(
    () => Promise.resolve(),
    60_000,
    () => undefined,
  );
  await sleep(5);
  const startedAt = Date.now();
  await repeating.close();
  expect(Date.now() - startedAt).toBeLessThan(1_000);
});
