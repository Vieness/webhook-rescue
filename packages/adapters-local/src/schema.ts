import type {
  DestinationState,
  MessageStatus,
  PauseReason,
  Portion,
  StopReason,
} from '@webhook-rescue/core';
import { sql } from 'drizzle-orm';
import {
  check,
  customType,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
} from 'drizzle-orm/pg-core';

const instant = customType<{ data: number; driverData: Date | string }>({
  dataType: () => 'timestamp(3) with time zone',
  toDriver: (value) => new Date(value).toISOString(),
  fromDriver: (value) => new Date(value).getTime(),
});

export const events = pgTable(
  'events',
  {
    destinationId: text().notNull(),
    eventId: text().notNull(),
    status: text().$type<MessageStatus>().notNull(),
    attempts: integer().notNull(),
    leaseNumber: integer().notNull(),
    leaseUntil: instant(),
    lastAttemptAt: instant(),
    previousAttemptAt: instant(),
    nextAttemptAt: instant(),
    portionId: integer(),
    firstWaitingAt: instant(),
    lastProbedAt: instant(),
    receivedAt: instant().notNull(),
    deliveredAt: instant(),
    requeuedAt: instant(),
  },
  (table) => [
    primaryKey({ columns: [table.destinationId, table.eventId] }),
    index('events_by_status').on(table.destinationId, table.status, table.receivedAt),
    index('events_by_next_attempt').on(table.status, table.nextAttemptAt),
    check(
      'events_status_known',
      sql`${table.status} in ('queued', 'delivering', 'retrying', 'waiting', 'delivered', 'needs_attention')`,
    ),
  ],
);

const bytes = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => 'bytea' });

export const payloads = pgTable(
  'payloads',
  {
    destinationId: text().notNull(),
    eventId: text().notNull(),
    body: bytes().notNull(),
    contentType: text().notNull(),
  },
  (table) => [primaryKey({ columns: [table.destinationId, table.eventId] })],
);

export const destinations = pgTable(
  'destinations',
  {
    destinationId: text().primaryKey(),
    version: integer().notNull(),
    state: text().$type<DestinationState>().notNull(),
    reason: text().$type<PauseReason | StopReason>(),
    failureStreak: text().array().notNull(),
    badDataStreak: text().array().notNull(),
    lastSuccessAt: instant(),
    nextCheckAt: instant(),
    probeRound: integer().notNull(),
    probesLeft: integer().notNull(),
    sizeStep: integer().notNull(),
    portion: jsonb().$type<Portion>(),
    lastPortionId: integer().notNull(),
    openedAt: instant(),
    lockedBy: text(),
    lockedUntil: instant(),
  },
  (table) => [
    index('destinations_active')
      .on(table.state)
      .where(sql`${table.state} <> 'open' or ${table.openedAt} is not null`),
    check(
      'destinations_state_known',
      sql`${table.state} in ('open', 'paused', 'probing', 'draining', 'stopped')`,
    ),
  ],
);
