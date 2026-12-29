-- Hand-written. R10-F2, ADR-018a §2.5: the private receipt of a `cms_post` names its site by
-- `target.host`, the public host the payload builder gives, also when the receipt is not signed.
-- Every reader takes that value from the database or from the stored signed payload, never from
-- `base_url` in code. The expression is the one of `receipt_payload_core` (0130), which cannot be
-- called here: it refuses an action that is not closed. For one action of the session's org (or of
-- a client of it, as `app_org_visible` reads); a host that is not public, an action without a site,
-- another org's action, or an erased org: NULL.
CREATE FUNCTION receipt_target_host(p_action uuid) RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  org uuid;
BEGIN
  SELECT a.org_id INTO org FROM public.actions a WHERE a.id = p_action;
  IF org IS NULL OR NOT public.app_org_visible(org)
     OR EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = org) THEN
    RETURN NULL;
  END IF;
  RETURN (SELECT CASE WHEN s.org_id = a.org_id THEN public.receipt_link_host(s.base_url) END
            FROM public.actions a JOIN public.cms_sites s ON s.id = a.site_id
           WHERE a.id = p_action);
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION receipt_target_host(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION receipt_target_host(uuid) TO levyrail_app;
