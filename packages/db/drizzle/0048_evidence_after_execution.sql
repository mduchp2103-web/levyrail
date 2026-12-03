-- LEV-013 (#236, hard rule 6; docs/lev-013/spec.md §5b): the evidence a verification event cites
-- was written after the execution it speaks of. Before this, a row written at any earlier time
-- (also before the action ran) could be cited once the execution was SUCCEEDED.
--
-- recorded_at of an evidence row AND of an action event is the database's transaction time,
-- whatever the insert says: a row cannot be dated forward, and an execution's SUCCEEDED cannot
-- be dated back behind rows that were already there.
CREATE FUNCTION stamp_recorded_at() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  NEW.recorded_at := now();
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION stamp_recorded_at() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER verification_results_stamp BEFORE INSERT ON "verification_results"
  FOR EACH ROW EXECUTE FUNCTION stamp_recorded_at();
--> statement-breakpoint
CREATE TRIGGER action_events_stamp BEFORE INSERT ON "action_events"
  FOR EACH ROW EXECUTE FUNCTION stamp_recorded_at();
--> statement-breakpoint
-- check_verification_event() of 0034 with one more refusal (marked 0048); the rest is unchanged.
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
  -- 0048: no cited row is older than the execution's SUCCEEDED. Both times are the database's
  -- own transaction times: stamp_recorded_at() keeps an insert from choosing either.
  IF EXISTS (
    SELECT 1 FROM public.verification_results r
    WHERE r.id = ANY(ids) AND r.action_id = NEW.action_id AND r.org_id = NEW.org_id
      AND r.recorded_at < (SELECT max(e.recorded_at) FROM public.action_events e
                           WHERE e.action_id = NEW.action_id AND e.org_id = NEW.org_id
                             AND e.axis = 'execution' AND e.to_status = 'SUCCEEDED')) THEN
    RAISE EXCEPTION 'action %: verification evidence is older than the execution it speaks of', NEW.action_id
      USING ERRCODE = 'check_violation';
  END IF;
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
