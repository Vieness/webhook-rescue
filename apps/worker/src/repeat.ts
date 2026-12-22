import { setTimeout as sleep } from 'node:timers/promises';

export type Repeating = { close: () => Promise<void> };

export function repeat(
  task: () => Promise<void>,
  intervalMs: number,
  onError: (error: unknown) => void,
): Repeating {
  const stopping = new AbortController();
  const run = async () => {
    while (!stopping.signal.aborted) {
      await task().catch(onError);
      await sleep(intervalMs, undefined, { signal: stopping.signal }).catch(() => undefined);
    }
  };
  const running = run();
  return {
    close: () => {
      stopping.abort();
      return running;
    },
  };
}
