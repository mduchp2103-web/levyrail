-- Undo an action, ADR-020 §10 (amendment A3): a generic snapshot (`levyrail.action.v1`) carries
-- the key `undo` exactly when its action is an undo, naming that same original and the original's
-- snapshot hash. The snapshot builder cannot see the action row, so the check is here, where both
-- are. A `cms.unpublish_post` undo keeps its own schema (`levyrail.cms_unpublish.v1`) and is not
-- concerned. The rule applies when either the action row's snapshot_schema or the content's schema
-- is the generic one, so a snapshot cannot leave the rule by naming another schema in its content.
-- Before the trigger: no stored row may carry the key on the wrong action (none can: no code wrote
-- the key; the id and hash match is checked for new rows only).
DO $$
DECLARE
  n bigint;
BEGIN
  SELECT count(*) INTO n
    FROM action_snapshots s
    JOIN actions a ON a.id = s.action_id AND a.org_id = s.org_id
   WHERE s.content->>'schema' = 'levyrail.action.v1'
     AND ((s.content ? 'undo') IS DISTINCT FROM (a.undoes_action_id IS NOT NULL));
  IF n > 0 THEN
    RAISE EXCEPTION 'action_snapshots: % generic snapshots break the undo key rule', n
      USING ERRCODE = 'check_violation';
  END IF;
END
$$;
--> statement-breakpoint
CREATE FUNCTION check_snapshot_undo_key() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_undoes uuid;
  v_schema text;
  v_hash text;
  u jsonb;
BEGIN
  -- The action of the same org only. Fails closed on its own, whatever the order of the triggers.
  SELECT a.undoes_action_id, a.snapshot_schema INTO v_undoes, v_schema
    FROM public.actions a
   WHERE a.id = NEW.action_id AND a.org_id = NEW.org_id;
  IF NOT FOUND THEN
    PERFORM public.reject_cross_org('action_id');
  END IF;
  IF v_schema IS DISTINCT FROM 'levyrail.action.v1'
     AND NEW.content->>'schema' IS DISTINCT FROM 'levyrail.action.v1' THEN
    RETURN NEW;
  END IF;
  u := NEW.content->'undo';
  IF v_undoes IS NULL THEN
    IF NEW.content ? 'undo' THEN
      RAISE EXCEPTION 'action_snapshots: only an undo''s snapshot carries the key undo'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF u IS NULL OR jsonb_typeof(u) <> 'object'
     OR (u->>'undoes_action_id') IS DISTINCT FROM v_undoes::text THEN
    RAISE EXCEPTION 'action_snapshots: an undo''s snapshot names its own original in the key undo'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT o.snapshot_hash INTO v_hash
    FROM public.actions o
   WHERE o.id = v_undoes AND o.org_id = NEW.org_id;
  IF NOT FOUND OR v_hash IS NULL OR (u->>'original_snapshot_hash') IS DISTINCT FROM v_hash THEN
    RAISE EXCEPTION 'action_snapshots: an undo''s snapshot names its original''s snapshot hash'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION check_snapshot_undo_key() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER action_snapshots_undo_key BEFORE INSERT ON "action_snapshots"
  FOR EACH ROW EXECUTE FUNCTION check_snapshot_undo_key();
