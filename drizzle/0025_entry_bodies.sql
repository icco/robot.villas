CREATE TABLE "feed_entry_bodies" (
	"entry_id" integer PRIMARY KEY NOT NULL,
	"content" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "feed_entry_bodies" ADD CONSTRAINT "feed_entry_bodies_entry_id_feed_entries_id_fk" FOREIGN KEY ("entry_id") REFERENCES "public"."feed_entries"("id") ON DELETE cascade ON UPDATE no action;