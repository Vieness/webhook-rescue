CREATE SCHEMA "shop";
--> statement-breakpoint
CREATE TABLE "shop"."orders" (
	"shop_id" text NOT NULL,
	"event_id" text NOT NULL,
	"item" text NOT NULL,
	"quantity" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "orders_shop_id_event_id_pk" PRIMARY KEY("shop_id","event_id")
);
--> statement-breakpoint
CREATE TABLE "shop"."shops" (
	"shop_id" text PRIMARY KEY NOT NULL,
	"mode" text DEFAULT 'ok' NOT NULL,
	"duplicates" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "shops_mode_known" CHECK ("shop"."shops"."mode" in ('ok', 'down', 'broken', 'missing', 'rejecting', 'busy', 'losing'))
);
