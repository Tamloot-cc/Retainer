ALTER TABLE "job_plans" ADD COLUMN "channels_off" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "voice_agents" ADD COLUMN "channels_off" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "job_plans" ADD CONSTRAINT "job_plans_channels_off" CHECK ("job_plans"."channels_off" <@ array['email','whatsapp','phone']::text[]);--> statement-breakpoint
ALTER TABLE "voice_agents" ADD CONSTRAINT "voice_agents_channels_off" CHECK ("voice_agents"."channels_off" <@ array['email','whatsapp','phone']::text[]);