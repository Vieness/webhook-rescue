CREATE TABLE "payloads" (
	"destination_id" text NOT NULL,
	"event_id" text NOT NULL,
	"body" "bytea" NOT NULL,
	"content_type" text NOT NULL,
	CONSTRAINT "payloads_destination_id_event_id_pk" PRIMARY KEY("destination_id","event_id")
);
