-- LEV-013 slice A4.3a (docs/lev-013/spec.md §5a; ADR-006 §2.6, hard rule 6): the verification
-- plan of an action in the database. The evidence rule of 0015 names the two WordPress checks,
-- so a generic action verified by another check could never be VERIFIED, and loosening the rule
-- in code is the hole rule 6 forbids. actions.planned_checks holds the names of the checks
-- planned for the approved snapshot; VERIFIED needs a passing row of the verify job for EVERY
-- planned check, and an empty plan can never be VERIFIED.
-- Existing rows, and cms_post rows that leave the column null, keep the rule of 0015 unchanged
-- (null = rest_readback and public_url): no existing row or test changes meaning. For any other
-- target kind a null plan is "nothing to verify": a generic action is verified by its own plan
-- only, never by rows that merely carry the WordPress check names. The column is
-- immutable through guard_actions (it is not among the columns that may change).
ALTER TABLE "actions" ADD COLUMN "planned_checks" text[];--> statement-breakpoint
ALTER TABLE "actions" ADD CONSTRAINT "actions_planned_checks_valid" CHECK ("actions"."planned_checks" IS NULL OR (cardinality("actions"."planned_checks") <= 8
        AND array_position("actions"."planned_checks", NULL) IS NULL
        AND strpos(array_to_string("actions"."planned_checks", '|'), ',') = 0
        AND (cardinality("actions"."planned_checks") = 0
          OR array_to_string("actions"."planned_checks", ',') ~ '^[a-z][a-z0-9_]{0,63}(,[a-z][a-z0-9_]{0,63})*$')));
--> statement-breakpoint
-- No duplicate name in a plan (a CHECK constraint cannot count distinct elements).
CREATE FUNCTION check_action_planned_checks() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.planned_checks IS NOT NULL
     AND cardinality(NEW.planned_checks) <> (SELECT count(DISTINCT c) FROM unnest(NEW.planned_checks) c) THEN
    RAISE EXCEPTION 'actions: planned_checks names a check twice' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER actions_planned_checks BEFORE INSERT ON "actions"
  FOR EACH ROW EXECUTE FUNCTION check_action_planned_checks();
--> statement-breakpoint
-- The evidence of a verification event at commit (0015), with the plan in place of the two
-- hard-coded names:
--   * data.results is a non-empty array of verification_results ids, all of this action and org;
--   * the cited rows all belong to one job, a 'verify' job of the same action and org;
--   * an empty plan takes no verification event at all: verification stays NOT_CHECKED
--     (ADR-006 §2.6), so a receipt never says "checked" for an action with nothing to check;
--   * VERIFIED: every planned check has a 'pass' row among them, no row of a planned check is
--     anything but 'pass', and none of the rows is 'fail'. A row of a check outside the plan
--     does not count towards VERIFIED; its 'fail' still refuses VERIFIED and supports FAILED;
--   * FAILED: at least one 'fail' row; UNKNOWN: no 'fail', and VERIFIED not supported.
-- The error texts of 0015 are kept. A NULL anywhere refuses.
CREATE OR REPLACE FUNCTION check_verification_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  ids uuid[];
  plan text[];
  cited integer;
  jobs_cited integer;
  job uuid;
  all_pass boolean;
  any_fail boolean;
  ok boolean;
BEGIN
  IF NEW.axis <> 'verification' THEN RETURN NULL; END IF;
  IF jsonb_typeof(NEW.data->'results') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'action %: verification event without its evidence rows', NEW.action_id
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT coalesce(array_agg(DISTINCT v::uuid), '{}') INTO ids
    FROM jsonb_array_elements_text(NEW.data->'results') v;
  -- A null plan is the rule of 0015 for the WordPress rows it was written for, and for those
  -- only: any other action without a plan has nothing to verify (as with an empty plan).
  SELECT CASE WHEN a.planned_checks IS NOT NULL THEN a.planned_checks
              WHEN a.target_kind = 'cms_post' THEN ARRAY['rest_readback', 'public_url']
              ELSE '{}'::text[] END INTO plan
    FROM public.actions a WHERE a.id = NEW.action_id AND a.org_id = NEW.org_id;
  SELECT count(*), count(DISTINCT r.job_id), min(r.job_id::text)::uuid, bool_or(r.result = 'fail')
    INTO cited, jobs_cited, job, any_fail
    FROM public.verification_results r
    WHERE r.id = ANY(ids) AND r.action_id = NEW.action_id AND r.org_id = NEW.org_id
      AND r.job_id IS NOT NULL;
  IF plan IS NULL OR cardinality(plan) = 0 THEN
    RAISE EXCEPTION 'action %: verification % is not supported by its evidence rows', NEW.action_id, NEW.to_status
      USING ERRCODE = 'check_violation';
  END IF;
  all_pass := NOT EXISTS (
      SELECT 1 FROM unnest(plan) p
      WHERE NOT EXISTS (
        SELECT 1 FROM public.verification_results r
        WHERE r.id = ANY(ids) AND r.action_id = NEW.action_id AND r.org_id = NEW.org_id
          AND r.job_id IS NOT NULL AND r.check = p AND r.result = 'pass'))
    AND NOT EXISTS (
      SELECT 1 FROM public.verification_results r
      WHERE r.id = ANY(ids) AND r.action_id = NEW.action_id AND r.org_id = NEW.org_id
        AND r.job_id IS NOT NULL AND r.check = ANY(plan) AND r.result IS DISTINCT FROM 'pass');
  ok := cited > 0 AND cited = cardinality(ids) AND jobs_cited = 1
    AND EXISTS (SELECT 1 FROM public.jobs j WHERE j.id = job AND j.kind = 'verify'
                AND j.action_id = NEW.action_id AND j.org_id = NEW.org_id)
    AND CASE NEW.to_status
      WHEN 'VERIFIED' THEN all_pass AND NOT any_fail
      WHEN 'FAILED' THEN any_fail
      WHEN 'UNKNOWN' THEN NOT any_fail AND NOT all_pass
      ELSE false END;
  IF ok IS NOT TRUE THEN
    RAISE EXCEPTION 'action %: verification % is not supported by its evidence rows', NEW.action_id, NEW.to_status
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION check_action_planned_checks() FROM PUBLIC;
