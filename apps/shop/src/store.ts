import { fileURLToPath } from 'node:url';
import { asc, eq, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import type { ShopMode } from './mode.ts';
import { orders, shops } from './schema.ts';

export type Order = { item: string; quantity: number };

export type ShopSummary = { mode: ShopMode; duplicates: number; eventIds: string[] };

const migrationsFolder = fileURLToPath(new URL('../migrations', import.meta.url));

export class ShopStore {
  readonly #pool: Pool;
  readonly #database: NodePgDatabase;

  constructor(connectionString: string) {
    this.#pool = new Pool({ connectionString, max: 10, connectionTimeoutMillis: 5_000 });
    this.#pool.on('error', () => undefined);
    this.#database = drizzle({ client: this.#pool, casing: 'snake_case' });
  }

  async migrate(): Promise<void> {
    await migrate(this.#database, { migrationsFolder, migrationsTable: 'shop_migrations' });
  }

  createOrder(shopId: string, eventId: string, order: Order): Promise<'created' | 'duplicate'> {
    return this.#database.transaction(async (transaction) => {
      const created = await transaction
        .insert(orders)
        .values({ shopId, eventId, ...order })
        .onConflictDoNothing()
        .returning({ eventId: orders.eventId });
      if (created.length > 0) {
        return 'created';
      }
      await transaction
        .insert(shops)
        .values({ shopId, duplicates: 1 })
        .onConflictDoUpdate({
          target: shops.shopId,
          set: { duplicates: sql`${shops.duplicates} + 1` },
        });
      return 'duplicate';
    });
  }

  async getMode(shopId: string): Promise<ShopMode> {
    const [row] = await this.#database
      .select({ mode: shops.mode })
      .from(shops)
      .where(eq(shops.shopId, shopId));
    return row?.mode ?? 'ok';
  }

  async setMode(shopId: string, mode: ShopMode): Promise<void> {
    await this.#database
      .insert(shops)
      .values({ shopId, mode })
      .onConflictDoUpdate({ target: shops.shopId, set: { mode } });
  }

  async getSummary(shopId: string): Promise<ShopSummary> {
    const [row] = await this.#database.select().from(shops).where(eq(shops.shopId, shopId));
    const created = await this.#database
      .select({ eventId: orders.eventId })
      .from(orders)
      .where(eq(orders.shopId, shopId))
      .orderBy(asc(orders.createdAt), asc(orders.eventId));
    return {
      mode: row?.mode ?? 'ok',
      duplicates: row?.duplicates ?? 0,
      eventIds: created.map((order) => order.eventId),
    };
  }

  async close(): Promise<void> {
    await this.#pool.end();
  }
}
