-- Identity resolution and the provider retry keys span workspaces. These
-- tables are private to Retainer's server and workers (the runtime role).
GRANT SELECT, INSERT, UPDATE, DELETE ON
  public.agent_whatsapp_links, public.agent_whatsapp_blocks,
  public.agent_whatsapp_notices, public.agent_whatsapp_challenges,
  public.agent_whatsapp_rates, public.agent_whatsapp_inbox, public.agent_whatsapp_adapter_state,
  public.agent_whatsapp_receipts
TO retainer_app;
