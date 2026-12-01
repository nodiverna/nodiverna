-- The portal releases (docs/self-hosting.md, "Portal updates"): the 10 highest stable versions vX.Y.Z of the GitHub
-- release list, and when a check last read the whole list. Both start empty; the next check fills them. It requests no
-- check.
CREATE TABLE "portal_releases" (
	"version" text PRIMARY KEY NOT NULL,
	"published_at" bigint,
	"notes" text NOT NULL,
	"notes_truncated" boolean NOT NULL
);
--> statement-breakpoint
CREATE TABLE "portal_update_state" (
	"id" smallint PRIMARY KEY NOT NULL,
	"checked_at" bigint NOT NULL,
	CONSTRAINT "portal_update_state_single_row" CHECK (id = 1)
);
