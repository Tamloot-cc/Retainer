DROP FUNCTION public.retainer_set_extension_ai_consent(boolean, jsonb, boolean);
--> statement-breakpoint
UPDATE public.workspaces SET settings = settings - 'aiConsent'
WHERE settings ? 'aiConsent';
