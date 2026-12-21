import { describe, expect, it } from 'vitest';
import { settings } from '../src/index.ts';

describe('settings', () => {
  it('gives every outer timeout more time than the one inside it', () => {
    expect(settings.handlerTimeoutMs).toBeGreaterThan(settings.httpTimeoutMs);
    expect(settings.leaseDurationMs).toBeGreaterThan(settings.handlerTimeoutMs);
    expect(settings.visibilityTimeoutMs).toBeGreaterThan(settings.leaseDurationMs);
    expect(settings.portionDeadlineMs).toBeGreaterThan(settings.visibilityTimeoutMs);
  });

  it('keeps the visibility timeout at six handler timeouts or more', () => {
    expect(settings.visibilityTimeoutMs).toBeGreaterThanOrEqual(6 * settings.handlerTimeoutMs);
  });

  it('never plans a retry longer than the queue can delay', () => {
    expect(Math.max(...settings.retryDelaysMs)).toBeLessThanOrEqual(settings.maxQueueDelayMs);
  });

  it('keeps payloads longer than a message can wait or sit in the dead letter queue', () => {
    expect(settings.payloadRetentionMs).toBeGreaterThan(
      settings.maxWaitingMs + settings.deadLetterRetentionMs,
    );
  });
});
