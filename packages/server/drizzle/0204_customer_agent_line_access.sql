-- Browser delivery has no line or inbox writes. The operator and ingress
-- will receive their write privileges when those paths are added.
GRANT SELECT ON public.customer_numbers, public.customer_agent_lines,
  public.customer_messages TO retainer_app;
