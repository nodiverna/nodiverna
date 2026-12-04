-- The conversation grants of the device assistant (docs/ai-assistant.md, lib/step-up.ts rule 5): the first PowerShell
-- script of a conversation confirms MFA, and later scripts of the same conversation, device and MFA login session run
-- without a new proof for at most 1 hour. Only the SHA-256 of the token is stored. The table starts empty.
CREATE TABLE "assistant_script_grants" (
	"token_hash" text PRIMARY KEY NOT NULL,
	"principal" text NOT NULL,
	"session_hash" text NOT NULL,
	"server_id" text NOT NULL,
	"conversation_id" text NOT NULL,
	"created_at" bigint NOT NULL,
	"expires_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE INDEX "idx_assistant_script_grants_expiry" ON "assistant_script_grants" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "idx_assistant_script_grants_principal" ON "assistant_script_grants" USING btree ("principal");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_assistant_script_grants_conversation" ON "assistant_script_grants" USING btree ("principal","session_hash","server_id","conversation_id");