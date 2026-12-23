-- app_org_visible returns false, never NULL, when the session has no org (escape record, pattern
-- 29, #1886). `target = NULL` is NULL, so a plpgsql `IF NOT app_org_visible(x) THEN raise` let a
-- caller with no `app.org_id` through (fail open), in the six SECURITY DEFINER functions of 0010,
-- 0011, 0012, 0033, 0124 and 0137. RLS policies are unchanged by this: a USING clause treats NULL
-- and false alike. Same body otherwise; same owner and grants, and the search_path of 0026.
CREATE OR REPLACE FUNCTION app_org_visible(target uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT coalesce(
    target = app_current_org_id()
    OR EXISTS (
      SELECT 1 FROM public.organizations o
      WHERE o.id = target AND o.parent_org_id = app_current_org_id()
    ),
    false)
$$;
