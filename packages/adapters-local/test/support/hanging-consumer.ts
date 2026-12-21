import { BullQueue } from '../../src/index.ts';

const [url, name] = process.argv.slice(2);
if (url === undefined || name === undefined) {
  throw new Error('Usage: hanging-consumer <redis url> <queue name>');
}

new BullQueue({ url, name }).consume(
  () => {
    process.stdout.write('taken\n');
    return new Promise(() => undefined);
  },
  { concurrency: 1, crashDetectionMs: 500 },
);
