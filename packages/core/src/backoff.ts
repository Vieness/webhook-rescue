import { settings } from './settings.ts';

export const maxAttempts = settings.retryDelaysMs.length + 1;

export function retryDelay(
  failedAttempts: number,
  retryAfterMs: number | null,
  random: number,
): number {
  const base = settings.retryDelaysMs[failedAttempts - 1];
  if (base === undefined) {
    throw new Error(`No retry is planned after ${String(failedAttempts)} failed attempts`);
  }
  const withJitter = Math.round(base * (1 + settings.retryJitterRatio * random));
  return Math.min(Math.max(withJitter, retryAfterMs ?? 0), settings.maxQueueDelayMs);
}

export function probeDelay(round: number, retryAfterMs: number | null): number {
  const lastIndex = settings.probeBackoffMs.length - 1;
  const base = settings.probeBackoffMs[Math.min(round, lastIndex)] ?? settings.healthIntervalMs;
  return Math.min(Math.max(base, retryAfterMs ?? 0), settings.maxQueueDelayMs);
}
