-- LEV-010 slice L2a (ADR-010 §2.8 point 2; docs/lev-010/spec-erasure.md §3): the write guard of
-- the append-only content tables. A BEFORE INSERT trigger on each of them passes the erasure
-- gate of the row's org (erasure_pass, 0064) and reads the marker:
-- * not erased: the row is stored as it is;
-- * erased, a table that records what happened (events, reports, results, observations, alerts,
--   limit changes, VAT blocks): every content column that is not NULL becomes the tombstone
--   ({"erased":true} for JSON, 'erased' for text), so the ledger still shows the step and holds
--   nothing of the customer's;
-- * erased, a table where a new row has no meaning (a snapshot, a draft, a site, an agent, a
--   user, a policy version, a connector account): refused, SQLSTATE LRE01 `content_erased`.
-- The trigger is named zz_erasure_guard so that it runs after the table's other BEFORE INSERT
-- triggers: they check the row as it was sent (and refuse what is invalid anyway with their own
-- error), and nothing reads the tombstone as content. It is one function for every table, so a
-- table added later needs one CREATE TRIGGER line and the completeness test of the erasure
-- slice (spec §8 item 6) names it when the line is missing.
-- kill_switches.reason is content too, but its insert must NOT take the erasure lock: the setter
-- holds the kill-switch hold row FOR UPDATE, and the agreed order is erasure rows first
-- (ADR-010 §2.8 point 1 as amended). It does not need to: erase_account() holds that hold row
-- FOR SHARE to commit, so a setter either committed before it (its row is seen by the erasure)
-- or runs after it and reads the marker here, in a statement after its own lock.
CREATE FUNCTION erasure_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  row_json jsonb;
  patch jsonb := '{}'::jsonb;
  col text;
  i integer;
BEGIN
  IF public.erasure_pass(NEW.org_id) IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_ARGV[0] = 'refuse' THEN
    RAISE EXCEPTION 'content_erased: the content of this organization was erased; % takes no new row', TG_TABLE_NAME
      USING ERRCODE = 'LRE01';
  END IF;
  IF TG_ARGV[0] IS DISTINCT FROM 'tombstone' OR TG_NARGS < 2 THEN
    RAISE EXCEPTION 'erasure guard: % has no mode or no column', TG_TABLE_NAME USING ERRCODE = 'internal_error';
  END IF;
  row_json := to_jsonb(NEW);
  FOR i IN 1 .. TG_NARGS - 1 LOOP
    col := TG_ARGV[i];
    IF NOT row_json ? col THEN
      RAISE EXCEPTION 'erasure guard: % has no column %', TG_TABLE_NAME, col USING ERRCODE = 'internal_error';
    END IF;
    IF jsonb_typeof(row_json -> col) <> 'null' THEN
      patch := patch || jsonb_build_object(col,
        CASE WHEN EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a
                          WHERE a.attrelid = TG_RELID AND a.attname = col
                            AND a.atttypid = 'pg_catalog.jsonb'::regtype)
             THEN '{"erased":true}'::jsonb ELSE to_jsonb('erased'::text) END);
    END IF;
  END LOOP;
  RETURN jsonb_populate_record(NEW, patch);
END
$$;
--> statement-breakpoint
CREATE FUNCTION erasure_guard_switch_reason() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  -- A person's own words only: an operator's reason and the system's fixed reason are not the
  -- customer's content (and the system's is checked by kill_switches_actor_shape).
  IF NEW.org_id IS NOT NULL AND NEW.actor_kind = 'user' AND NEW.reason IS NOT NULL
     AND EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = NEW.org_id) THEN
    NEW.reason := 'erased';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION erasure_guard(), erasure_guard_switch_reason() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER zz_erasure_guard_reason BEFORE INSERT ON "kill_switches"
  FOR EACH ROW EXECUTE FUNCTION erasure_guard_switch_reason();
--> statement-breakpoint
CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON "action_events"
  FOR EACH ROW EXECUTE FUNCTION erasure_guard('tombstone', 'reason','data');
--> statement-breakpoint
CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON "action_observations"
  FOR EACH ROW EXECUTE FUNCTION erasure_guard('tombstone', 'evidence');
--> statement-breakpoint
CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON "cost_alerts"
  FOR EACH ROW EXECUTE FUNCTION erasure_guard('tombstone', 'data');
--> statement-breakpoint
CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON "cost_events"
  FOR EACH ROW EXECUTE FUNCTION erasure_guard('tombstone', 'reason','data');
--> statement-breakpoint
CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON "execution_reports"
  FOR EACH ROW EXECUTE FUNCTION erasure_guard('tombstone', 'usage_result');
--> statement-breakpoint
CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON "vat_info_blocks"
  FOR EACH ROW EXECUTE FUNCTION erasure_guard('tombstone', 'block');
--> statement-breakpoint
CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON "verification_results"
  FOR EACH ROW EXECUTE FUNCTION erasure_guard('tombstone', 'evidence');
--> statement-breakpoint
CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON "wallet_limit_events"
  FOR EACH ROW EXECUTE FUNCTION erasure_guard('tombstone', 'before','after');
--> statement-breakpoint
CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON "action_agents"
  FOR EACH ROW EXECUTE FUNCTION erasure_guard('refuse');
--> statement-breakpoint
CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON "action_snapshots"
  FOR EACH ROW EXECUTE FUNCTION erasure_guard('refuse');
--> statement-breakpoint
CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON "cms_drafts"
  FOR EACH ROW EXECUTE FUNCTION erasure_guard('refuse');
--> statement-breakpoint
CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON "cms_sites"
  FOR EACH ROW EXECUTE FUNCTION erasure_guard('refuse');
--> statement-breakpoint
CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON "connector_accounts"
  FOR EACH ROW EXECUTE FUNCTION erasure_guard('refuse');
--> statement-breakpoint
CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON "policies"
  FOR EACH ROW EXECUTE FUNCTION erasure_guard('refuse');
--> statement-breakpoint
CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON "users"
  FOR EACH ROW EXECUTE FUNCTION erasure_guard('refuse');
