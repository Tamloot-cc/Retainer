GRANT SELECT, INSERT, UPDATE, DELETE ON public.customer_agents,
  public.customer_agent_proposals, public.customer_conversations,
  public.customer_action_calls TO retainer_app;
--> statement-breakpoint
GRANT SELECT, INSERT ON public.customer_agent_versions TO retainer_app;
