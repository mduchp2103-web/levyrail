CREATE TABLE "verification_mismatches" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"action_id" uuid NOT NULL,
	"claimed_by" text NOT NULL,
	"failed_checks" text[] NOT NULL,
	"verification_event_seq" integer NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "verification_mismatches_action_unique" UNIQUE("action_id"),
	CONSTRAINT "verification_mismatches_claimed_by_known" CHECK ("verification_mismatches"."claimed_by" IN ('report', 'dispatch')),
	CONSTRAINT "verification_mismatches_failed_checks_some" CHECK (cardinality("verification_mismatches"."failed_checks") >= 1)
);
--> statement-breakpoint
ALTER TABLE "verification_mismatches" ADD CONSTRAINT "verification_mismatches_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verification_mismatches" ADD CONSTRAINT "verification_mismatches_action_id_actions_id_fk" FOREIGN KEY ("action_id") REFERENCES "public"."actions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "verification_mismatches_org_recorded_idx" ON "verification_mismatches" USING btree ("org_id","recorded_at");--> statement-breakpoint
-- LEV-021 slice 1 (docs/debut/f8-verification-mismatch-spec.md §3): one row per action whose
-- agent or executor said "done" while the independent read of one verifier run said otherwise.
-- History: never updated or deleted, also when a later run passes. Ids and check names only.
-- Tenants read their rows; nobody inserts directly: `record_verification_mismatch()` writes.
REVOKE ALL ON verification_mismatches FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON verification_mismatches TO levyrail_app;
--> statement-breakpoint
ALTER TABLE "verification_mismatches" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY verification_mismatches_tenant ON "verification_mismatches" FOR SELECT TO levyrail_app
  USING (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER verification_mismatches_same_org BEFORE INSERT ON "verification_mismatches"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('action_id:actions');
--> statement-breakpoint
-- A new row, whoever inserts it: stamped by the database, and only for an action that is
-- SUCCEEDED + FAILED at that moment (spec §3). Triggers fire in name order: *_same_org first.
CREATE FUNCTION check_verification_mismatch_state() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  a public.actions%ROWTYPE;
BEGIN
  NEW.recorded_at := clock_timestamp();
  SELECT * INTO a FROM public.actions x WHERE x.id = NEW.action_id FOR UPDATE;
  IF a.execution_status IS DISTINCT FROM 'SUCCEEDED' OR a.verification_status IS DISTINCT FROM 'FAILED' THEN
    RAISE EXCEPTION 'verification_mismatches: only for an action that is SUCCEEDED and FAILED'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION check_verification_mismatch_state() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER verification_mismatches_state BEFORE INSERT ON "verification_mismatches"
  FOR EACH ROW EXECUTE FUNCTION check_verification_mismatch_state();
--> statement-breakpoint
CREATE TRIGGER verification_mismatches_append_only BEFORE UPDATE OR DELETE ON "verification_mismatches"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER verification_mismatches_no_truncate BEFORE TRUNCATE ON "verification_mismatches"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
-- Called in the transaction of the verifier run, after its verification event (spec §3). The
-- tenant comes from the session (`app.org_id`), never from an argument: an action of another
-- org is answered like an action that is no mismatch. Answers:
--   not_a_mismatch    the action is not this org's; the org's content was erased (ADR-010 §2.4);
--                     the action is not SUCCEEDED + FAILED; or SUCCEEDED was nobody's claim (a
--                     reconciliation or an operator's decision, not a report or a dispatch).
--   already_recorded  the action has its row (one per action, whatever the later runs say).
--   recorded          the row was written; the caller queues the outbox event in this transaction.
-- It raises when the caller's facts are not those stored: `p_event_seq` must be the latest
-- verification event of the action, and `p_failed_checks` exactly the checks with result `fail`
-- among the result rows that event cites.
CREATE FUNCTION record_verification_mismatch(p_action uuid, p_failed_checks text[], p_event_seq integer)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  org uuid := public.app_current_org_id();
  a public.actions%ROWTYPE;
  ev public.action_events%ROWTYPE;
  src text;
  claim text;
  failed text[];
  given text[];
BEGIN
  IF org IS NULL OR p_action IS NULL THEN RETURN 'not_a_mismatch'; END IF;
  SELECT * INTO a FROM public.actions x WHERE x.id = p_action AND x.org_id = org FOR UPDATE;
  IF NOT FOUND THEN RETURN 'not_a_mismatch'; END IF;
  IF EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = org) THEN
    RETURN 'not_a_mismatch';
  END IF;
  IF a.execution_status IS DISTINCT FROM 'SUCCEEDED' OR a.verification_status IS DISTINCT FROM 'FAILED' THEN
    RETURN 'not_a_mismatch';
  END IF;
  SELECT e.source INTO src FROM public.action_events e
    WHERE e.action_id = a.id AND e.axis = 'execution' AND e.to_status = 'SUCCEEDED'
    ORDER BY e.seq DESC LIMIT 1;
  claim := CASE WHEN a.execution_mode = 'delegated' AND src = 'report' THEN 'report'
                WHEN a.execution_mode = 'managed' AND src = 'dispatch' THEN 'dispatch' END;
  IF claim IS NULL THEN RETURN 'not_a_mismatch'; END IF;

  SELECT * INTO ev FROM public.action_events e
    WHERE e.action_id = a.id AND e.axis = 'verification' ORDER BY e.seq DESC LIMIT 1;
  IF ev.seq IS DISTINCT FROM p_event_seq OR ev.to_status IS DISTINCT FROM 'FAILED' THEN
    RAISE EXCEPTION 'record_verification_mismatch: event % is not the verification event of the latest run of action %', p_event_seq, a.id
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT coalesce(array_agg(DISTINCT r."check" ORDER BY r."check"), '{}'::text[]) INTO failed
    FROM public.verification_results r
    WHERE r.action_id = a.id AND r.org_id = a.org_id AND r.result = 'fail'
      AND r.id::text IN (SELECT jsonb_array_elements_text(ev.data->'results'));
  SELECT coalesce(array_agg(c ORDER BY c), '{}'::text[]) INTO given FROM unnest(p_failed_checks) c;
  IF cardinality(failed) = 0 OR given IS DISTINCT FROM failed THEN
    RAISE EXCEPTION 'record_verification_mismatch: the failed checks given are not those of the run of action %', a.id
      USING ERRCODE = 'check_violation';
  END IF;

  INSERT INTO public.verification_mismatches (id, org_id, action_id, claimed_by, failed_checks, verification_event_seq)
    VALUES (gen_random_uuid(), a.org_id, a.id, claim, failed, ev.seq)
    ON CONFLICT (action_id) DO NOTHING;
  IF NOT FOUND THEN RETURN 'already_recorded'; END IF;
  RETURN 'recorded';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION record_verification_mismatch(uuid, text[], integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION record_verification_mismatch(uuid, text[], integer) TO levyrail_app;
