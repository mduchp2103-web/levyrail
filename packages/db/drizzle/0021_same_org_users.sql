-- Escape (docs/escapes.md, found in LEV-004b-2): for a `users` reference, the agency exception
-- `ref_org = (parent of NEW.org_id)` is NULL when the row's org has no parent; `NOT (... AND
-- NULL)` is NULL and `IF NULL` never raises, so a user of ANY other org was accepted
-- (api_keys.user_id, approvals.approver_user_id). The exception is now NULL-safe (`IS NOT TRUE`): it applies only when the parent exists and
-- equals the user's org.
CREATE OR REPLACE FUNCTION check_refs_same_org() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  pair text;
  col text;
  tbl text;
  ref uuid;
  ref_org uuid;
  parent uuid;
BEGIN
  FOREACH pair IN ARRAY TG_ARGV LOOP
    col := split_part(pair, ':', 1);
    tbl := split_part(pair, ':', 2);
    ref := (to_jsonb(NEW) ->> col)::uuid;
    CONTINUE WHEN ref IS NULL;
    ref_org := org_of(tbl::regclass, ref);
    IF ref_org IS DISTINCT FROM NEW.org_id THEN
      parent := (SELECT parent_org_id FROM organizations WHERE id = NEW.org_id);
      IF (tbl = 'users' AND parent IS NOT NULL AND ref_org = parent) IS NOT TRUE THEN
        PERFORM reject_cross_org(col);
      END IF;
    END IF;
  END LOOP;
  RETURN NEW;
END
$$;
