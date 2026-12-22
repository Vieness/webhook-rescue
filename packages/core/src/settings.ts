const second = 1_000;
const minute = 60 * second;
const day = 24 * 60 * minute;

export const settings = {
  retryDelaysMs: [10 * second, minute, 5 * minute, 15 * minute],
  retryJitterRatio: 0.2,
  maxQueueDelayMs: 15 * minute,
  failureStreak: 5,
  healthIntervalMs: minute,
  probesPerRound: 2,
  probeBackoffMs: [minute, 2 * minute, 4 * minute, 8 * minute, 15 * minute],
  portionSizes: [1, 5, 20],
  portionDeadlineMs: 5 * minute,
  lateWaitingCheckMs: 5 * minute,
  recoveryLockMs: minute,
  maxWaitingMs: 3 * day,
  stuckAfterMs: 5 * minute,
  abandonedAfterMs: 20 * minute,
  sweepBatchSize: 100,
  healthTimeoutMs: 5 * second,
  httpTimeoutMs: 15 * second,
  handlerTimeoutMs: 30 * second,
  leaseDurationMs: 45 * second,
  visibilityTimeoutMs: 180 * second,
  infrastructureRetryMs: 15 * minute,
  maxReceiveCount: 20,
  queueSendTimeoutMs: 2 * second,
  timestampToleranceMs: 5 * minute,
  maxBodyBytes: 256 * 1024,
  payloadRetentionMs: 30 * day,
  deadLetterRetentionMs: 14 * day,
  demoSessionLifetimeMs: day,
} as const;
