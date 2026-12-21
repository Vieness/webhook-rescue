import { sql } from 'drizzle-orm';
import { check, integer, pgSchema, primaryKey, text, timestamp } from 'drizzle-orm/pg-core';
import type { ShopMode } from './mode.ts';

export const shop = pgSchema('shop');

export const orders = shop.table(
  'orders',
  {
    shopId: text().notNull(),
    eventId: text().notNull(),
    item: text().notNull(),
    quantity: integer().notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.shopId, table.eventId] })],
);

export const shops = shop.table(
  'shops',
  {
    shopId: text().primaryKey(),
    mode: text().$type<ShopMode>().notNull().default('ok'),
    duplicates: integer().notNull().default(0),
  },
  (table) => [
    check(
      'shops_mode_known',
      sql`${table.mode} in ('ok', 'down', 'broken', 'missing', 'rejecting', 'busy', 'losing')`,
    ),
  ],
);
