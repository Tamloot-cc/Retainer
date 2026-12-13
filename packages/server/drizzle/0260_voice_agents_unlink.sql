ALTER TABLE "customer_agent_lines" DROP CONSTRAINT "customer_agent_lines_agent_fk";
--> statement-breakpoint
ALTER TABLE "customer_agent_proposals" DROP CONSTRAINT "customer_agent_proposals_agent_fk";
--> statement-breakpoint
ALTER TABLE "customer_agent_versions" DROP CONSTRAINT "customer_agent_versions_agent_fk";
--> statement-breakpoint
ALTER TABLE "customer_agents" DROP CONSTRAINT "customer_agents_active_version_fk";
--> statement-breakpoint
ALTER TABLE "customer_conversations" DROP CONSTRAINT "customer_conversations_agent_fk";
--> statement-breakpoint
ALTER TABLE "customer_conversations" DROP CONSTRAINT "customer_conversations_version_fk";
--> statement-breakpoint
ALTER TABLE "customer_conversations" DROP CONSTRAINT "customer_conversations_line_fk";
