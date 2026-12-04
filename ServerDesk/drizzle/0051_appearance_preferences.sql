ALTER TABLE "account_preferences" ADD COLUMN "theme" text;--> statement-breakpoint
ALTER TABLE "account_preferences" ADD COLUMN "scheme_light" text;--> statement-breakpoint
ALTER TABLE "account_preferences" ADD COLUMN "scheme_dark" text;--> statement-breakpoint
ALTER TABLE "account_preferences" ADD CONSTRAINT "account_preferences_theme" CHECK (theme IN ('light','dark','system'));--> statement-breakpoint
ALTER TABLE "account_preferences" ADD CONSTRAINT "account_preferences_scheme_pair" CHECK ((scheme_light IS NULL) = (scheme_dark IS NULL));