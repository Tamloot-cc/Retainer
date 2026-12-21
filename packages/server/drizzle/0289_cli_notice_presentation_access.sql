-- Keep the original function available during rolling deployments. Both writers use the same authorization and notice transaction.
CREATE FUNCTION retainer_cli_notice_with_presentation(subject uuid,login uuid,approval uuid,required_role text,kind text,detail text,undo text,urgent boolean,workspace_path text,presentation jsonb)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF approval IS NULL OR public.retainer_cli_elevation_deadline(subject,login,approval,required_role) IS NULL THEN RETURN false; END IF;
  INSERT INTO public.cli_notices(window_id,kind,detail,undo,urgent,workspace_path,presentation)
    SELECT w.approval_id,kind,detail,
      CASE WHEN undo LIKE '%retainer %' AND undo NOT LIKE '%--workspace %' THEN undo || ' --workspace ' || current_setting('app.workspace_id') ELSE undo END,
      urgent,workspace_path,
      CASE WHEN presentation->'undo'->>'kind' IN ('command','pause','if_applied') AND presentation->'undo'->>'command' NOT LIKE '%--workspace %'
        THEN jsonb_set(presentation, '{undo,command}', to_jsonb((presentation->'undo'->>'command') || ' --workspace ' || current_setting('app.workspace_id')))
        ELSE presentation END
    FROM public.cli_windows w WHERE w.approval_id=approval AND NOT w.summarized;
  RETURN FOUND;
END
$$;
REVOKE ALL ON FUNCTION retainer_cli_notice_with_presentation(uuid,uuid,uuid,text,text,text,text,boolean,text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION retainer_cli_notice_with_presentation(uuid,uuid,uuid,text,text,text,text,boolean,text,jsonb) TO retainer_app;
