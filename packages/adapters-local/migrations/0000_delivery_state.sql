CREATE TABLE "destinations" (
	"destination_id" text PRIMARY KEY NOT NULL,
	"version" integer NOT NULL,
	"state" text NOT NULL,
	"reason" text,
	"failure_streak" text[] NOT NULL,
	"bad_data_streak" text[] NOT NULL,
	"last_success_at" timestamp(3) with time zone,
	"next_check_at" timestamp(3) with time zone,
	"probe_round" integer NOT NULL,
	"probes_left" integer NOT NULL,
	"size_step" integer NOT NULL,
	"portion" jsonb,
	"last_portion_id" integer NOT NULL,
	"opened_at" timestamp(3) with time zone,
	"locked_by" text,
	"locked_until" timestamp(3) with time zone,
	CONSTRAINT "destinations_state_known" CHECK ("destinations"."state" in ('open', 'paused', 'probing', 'draining', 'stopped'))
);
--> statement-breakpoint
CREATE TABLE "events" (
	"destination_id" text NOT NULL,
	"event_id" text NOT NULL,
	"status" text NOT NULL,
	"attempts" integer NOT NULL,
	"lease_number" integer NOT NULL,
	"lease_until" timestamp(3) with time zone,
	"last_attempt_at" timestamp(3) with time zone,
	"previous_attempt_at" timestamp(3) with time zone,
	"next_attempt_at" timestamp(3) with time zone,
	"portion_id" integer,
	"first_waiting_at" timestamp(3) with time zone,
	"last_probed_at" timestamp(3) with time zone,
	"received_at" timestamp(3) with time zone NOT NULL,
	"delivered_at" timestamp(3) with time zone,
	CONSTRAINT "events_destination_id_event_id_pk" PRIMARY KEY("destination_id","event_id"),
	CONSTRAINT "events_status_known" CHECK ("events"."status" in ('queued', 'delivering', 'retrying', 'waiting', 'delivered', 'needs_attention'))
);
--> statement-breakpoint
CREATE INDEX "destinations_active" ON "destinations" USING btree ("state") WHERE "destinations"."state" <> 'open' or "destinations"."opened_at" is not null;--> statement-breakpoint
CREATE INDEX "events_by_status" ON "events" USING btree ("destination_id","status","received_at");--> statement-breakpoint
CREATE INDEX "events_by_next_attempt" ON "events" USING btree ("status","next_attempt_at");