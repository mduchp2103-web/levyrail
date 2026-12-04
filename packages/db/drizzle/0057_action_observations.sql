CREATE TABLE "action_observations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"action_id" uuid NOT NULL,
	"job_id" uuid NOT NULL,
	"check" text NOT NULL,
	"result" text NOT NULL,
	"address_class" text,
	"evidence" jsonb NOT NULL,
	"checked_at" timestamp with time zone NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_xact" text DEFAULT (pg_current_xact_id())::text NOT NULL,
	CONSTRAINT "action_observations_job_unique" UNIQUE("job_id"),
	CONSTRAINT "action_observations_check_format" CHECK ("action_observations"."check" ~ '^[a-z][a-z0-9_]{0,63}$'),
	CONSTRAINT "action_observations_result_known" CHECK ("action_observations"."result" IN ('present', 'not_seen', 'inconclusive')),
	CONSTRAINT "action_observations_address_class_known" CHECK ("action_observations"."address_class" IS NULL OR "action_observations"."address_class" IN ('public', 'dev_allowed')),
	CONSTRAINT "action_observations_present_has_address" CHECK ("action_observations"."result" <> 'present' OR "action_observations"."address_class" IS NOT NULL)
);
--> statement-breakpoint
ALTER TABLE "action_observations" ADD CONSTRAINT "action_observations_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "action_observations" ADD CONSTRAINT "action_observations_action_id_actions_id_fk" FOREIGN KEY ("action_id") REFERENCES "public"."actions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "action_observations" ADD CONSTRAINT "action_observations_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "action_observations_action_idx" ON "action_observations" USING btree ("action_id","recorded_at");--> statement-breakpoint
-- LEV-013 A4.3, second part (docs/lev-013/spec.md §5c; ADR-007 §2.4 item 1, §2.8). The
-- read-only observation of a delegated action whose execution is UNKNOWN: one row per reconcile
-- job, written by the worker with the evidence of the check it ran. Only a `present` row lets
-- the execution leave UNKNOWN as SUCCEEDED (source `reconcile`); `not_seen` and `inconclusive`
-- are kept and change nothing.
GRANT SELECT, INSERT ON action_observations TO levyrail_app;
--> statement-breakpoint
ALTER TABLE "action_observations" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY action_observations_tenant ON "action_observations" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER action_observations_same_org BEFORE INSERT ON "action_observations"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('action_id:actions', 'job_id:jobs');
--> statement-breakpoint
-- A new row, whoever inserts it: stamped by the database; for a delegated action whose
-- execution is UNKNOWN; from a claimed reconcile job of that action; for a check of the plan
-- stored at propose (0034). Triggers fire in name order: *_same_org runs first.
CREATE FUNCTION check_action_observation_start() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  a public.actions%ROWTYPE;
  j public.jobs%ROWTYPE;
BEGIN
  NEW.recorded_at := clock_timestamp();
  NEW.created_xact := pg_current_xact_id()::text;
  SELECT * INTO a FROM public.actions x WHERE x.id = NEW.action_id FOR UPDATE;
  SELECT * INTO j FROM public.jobs x WHERE x.id = NEW.job_id;
  IF a.execution_mode IS DISTINCT FROM 'delegated' OR a.execution_status IS DISTINCT FROM 'UNKNOWN' THEN
    RAISE EXCEPTION 'action_observations: only for a delegated action whose execution is UNKNOWN'
      USING ERRCODE = 'check_violation';
  END IF;
  IF j.action_id IS DISTINCT FROM NEW.action_id OR j.kind IS DISTINCT FROM 'reconcile'
     OR j.status IS DISTINCT FROM 'claimed' THEN
    RAISE EXCEPTION 'action_observations: not a claimed reconcile job of this action'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT (NEW."check" = ANY(coalesce(a.planned_checks, '{}'::text[]))) THEN
    RAISE EXCEPTION 'action_observations: the check is not in the plan of this action'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER action_observations_start BEFORE INSERT ON "action_observations"
  FOR EACH ROW EXECUTE FUNCTION check_action_observation_start();
--> statement-breakpoint
CREATE TRIGGER action_observations_append_only BEFORE UPDATE OR DELETE ON "action_observations"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER action_observations_no_truncate BEFORE TRUNCATE ON "action_observations"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
-- The execution axis (amends 0056). Two changes, marked 0057 in the body: UNKNOWN → SUCCEEDED
-- with source 'reconcile' is bound, for a delegated action, to the observation row of the same
-- transaction (a managed action keeps the rule of 0014); and a delegated action with a plan
-- that ends UNKNOWN gets a reconcile job.
CREATE OR REPLACE FUNCTION apply_action_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  a public.actions%ROWTYPE;
  cur text;
  ok boolean;
  auth text;
  exec text;
  ver text;
  outcome_source text;
BEGIN
  SELECT * INTO a FROM public.actions WHERE id = NEW.action_id FOR UPDATE;
  IF a.org_id IS DISTINCT FROM NEW.org_id THEN PERFORM public.reject_cross_org('action_id'); END IF;
  cur := CASE NEW.axis WHEN 'authorization' THEN a.authorization_status
                       WHEN 'execution' THEN a.execution_status
                       ELSE a.verification_status END;
  IF NEW.from_status IS DISTINCT FROM cur THEN
    RAISE EXCEPTION 'action %: % is %, not %', a.id, NEW.axis, cur, NEW.from_status
      USING ERRCODE = 'serialization_failure';
  END IF;
  IF a.closed_at IS NOT NULL AND NEW.axis <> 'verification' THEN
    RAISE EXCEPTION 'action %: closed; only verification events may follow', a.id
      USING ERRCODE = 'check_violation';
  END IF;
  ok := CASE NEW.axis
    WHEN 'authorization' THEN
      (cur = 'PENDING' AND NEW.to_status IN ('AUTHORIZED', 'DENIED', 'REJECTED', 'EXPIRED', 'CANCELLED'))
      OR (cur = 'AUTHORIZED' AND NEW.to_status IN ('INVALIDATED', 'CANCELLED', 'EXPIRED')
          AND a.execution_status IN ('NOT_STARTED', 'QUEUED'))
    WHEN 'execution' THEN
      -- Only a managed cms_post action can be queued for dispatch.
      (cur = 'NOT_STARTED' AND NEW.to_status = 'QUEUED' AND a.authorization_status = 'AUTHORIZED'
          AND a.target_kind = 'cms_post' AND a.execution_mode = 'managed')
      OR (cur = 'QUEUED' AND NEW.to_status = 'NOT_STARTED')
      OR (cur = 'QUEUED' AND NEW.to_status = 'DISPATCHING' AND a.authorization_status = 'AUTHORIZED')
      -- ADR-007 §2.3: a delegated execution starts with its token, in the token's transaction.
      OR (cur = 'NOT_STARTED' AND NEW.to_status = 'DISPATCHING' AND a.execution_mode = 'delegated'
          AND a.authorization_status = 'AUTHORIZED' AND NEW.source = 'token'
          AND EXISTS (SELECT 1 FROM public.execution_tokens t
                        WHERE t.action_id = a.id AND t.created_xact = pg_current_xact_id()::text))
      OR (cur = 'DISPATCHING' AND NEW.to_status IN ('SUCCEEDED', 'FAILED', 'UNKNOWN')
          AND a.execution_mode = 'managed')
      -- ADR-007 §2.4: a delegated execution leaves DISPATCHING without a report only when its
      -- token is unredeemed and has expired (database wall clock) or was revoked; the reason
      -- says which. Its SUCCEEDED and FAILED come from the result report (S7).
      OR (cur = 'DISPATCHING' AND NEW.to_status = 'UNKNOWN' AND a.execution_mode = 'delegated'
          AND NEW.source = 'token_expiry' AND NEW.actor_kind = 'system'
          AND EXISTS (SELECT 1 FROM public.execution_tokens t
                        WHERE t.action_id = a.id AND t.redeemed_at IS NULL
                          AND NEW.reason = CASE WHEN t.revoked_at IS NOT NULL THEN 'token_revoked'
                                                WHEN t.expires_at <= clock_timestamp() THEN 'token_expired' END))
      -- ADR-007 §2.5: the result report of this transaction ends a delegated execution. While
      -- the token is live the outcome is the reported one; a late report only ever says UNKNOWN.
      OR (cur = 'DISPATCHING' AND a.execution_mode = 'delegated' AND NEW.source = 'report'
          AND NEW.actor_kind = 'system'
          AND EXISTS (SELECT 1 FROM public.execution_reports er
                        WHERE er.action_id = a.id AND er.created_xact = pg_current_xact_id()::text
                          AND NEW.to_status = CASE WHEN er.late THEN 'UNKNOWN'
                                                   WHEN er.outcome = 'succeeded' THEN 'SUCCEEDED'
                                                   WHEN er.outcome = 'failed' THEN 'FAILED'
                                                   ELSE 'UNKNOWN' END))
      -- ADR-001c §1: UNKNOWN → SUCCEEDED only by reconciliation (a read-back proving the
      -- publish); UNKNOWN → FAILED only by a recorded operator decision of a user of this org,
      -- with reason confirmed_not_written and the decision's note and evidence in data.
      OR (cur = 'UNKNOWN' AND NEW.to_status = 'SUCCEEDED' AND NEW.source = 'reconcile'
          -- 0057 (ADR-007 §2.4 item 1): for a delegated action only with the `present`
          -- observation row of this transaction, named by the event.
          AND (a.execution_mode IS DISTINCT FROM 'delegated'
               OR (NEW.actor_kind = 'system'
                   AND EXISTS (SELECT 1 FROM public.action_observations o
                                 WHERE o.action_id = a.id AND o.org_id = a.org_id
                                   AND o.result = 'present'
                                   AND o.created_xact = pg_current_xact_id()::text
                                   AND o.id::text = NEW.data->>'observation_id'))))
      OR (cur = 'UNKNOWN' AND NEW.to_status = 'FAILED' AND NEW.source = 'operator'
          AND NEW.actor_kind = 'user' AND NEW.actor_id IS NOT NULL
          AND coalesce(NEW.reason, '') = 'confirmed_not_written'
          AND coalesce(NEW.data->>'note', '') <> ''
          AND coalesce(jsonb_typeof(NEW.data->'evidence'), 'null') IN ('object', 'array', 'string')
          AND coalesce(NEW.data->'evidence', 'null'::jsonb) NOT IN ('{}'::jsonb, '[]'::jsonb, '""'::jsonb)
          AND EXISTS (SELECT 1 FROM public.users u WHERE u.id = NEW.actor_id AND u.org_id = a.org_id))
      -- ADR-007 §2.4 item 2: for a delegated action the operator may also record that the
      -- effect was executed, with a non-blank note. The level stays self_reported.
      OR (cur = 'UNKNOWN' AND NEW.to_status = 'SUCCEEDED' AND a.execution_mode = 'delegated'
          AND NEW.source = 'operator' AND NEW.actor_kind = 'user' AND NEW.actor_id IS NOT NULL
          AND coalesce(NEW.reason, '') = 'confirmed_executed'
          AND jsonb_typeof(NEW.data->'note') = 'string'
          AND regexp_replace(NEW.data->>'note', '[[:space:]\u00a0\u2000-\u200b\u3000]', '', 'g') <> ''
          AND EXISTS (SELECT 1 FROM public.users u WHERE u.id = NEW.actor_id AND u.org_id = a.org_id))
    -- Verification is about an executed effect (rule 6, issue #193): an event on this axis is
    -- accepted only once execution has SUCCEEDED.
    ELSE NEW.to_status IN ('VERIFIED', 'FAILED', 'UNKNOWN') AND a.execution_status = 'SUCCEEDED'
  END;
  -- Fail closed: a NULL anywhere in the predicate is a refusal, not a pass.
  IF ok IS NOT TRUE THEN
    RAISE EXCEPTION 'action %: % % → % is not allowed', a.id, NEW.axis, cur, NEW.to_status
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.seq := coalesce((SELECT max(seq) FROM public.action_events WHERE action_id = a.id), 0) + 1;
  auth := CASE WHEN NEW.axis = 'authorization' THEN NEW.to_status ELSE a.authorization_status END;
  exec := CASE WHEN NEW.axis = 'execution' THEN NEW.to_status ELSE a.execution_status END;
  ver := CASE WHEN NEW.axis = 'verification' THEN NEW.to_status ELSE a.verification_status END;
  outcome_source := CASE WHEN NEW.axis = 'execution' THEN NEW.source ELSE (
    SELECT e.source FROM public.action_events e
    WHERE e.action_id = a.id AND e.axis = 'execution' ORDER BY e.seq DESC LIMIT 1) END;
  PERFORM set_config('levyrail.action_apply', a.id::text, true);
  UPDATE public.actions SET
    authorization_status = auth,
    execution_status = exec,
    verification_status = ver,
    evidence_level = public.action_evidence_level(ver, exec, outcome_source),
    closed_at = CASE
      WHEN a.closed_at IS NOT NULL THEN a.closed_at
      WHEN exec IN ('SUCCEEDED', 'FAILED') THEN NEW.occurred_at
      WHEN exec = 'NOT_STARTED' AND auth IN ('DENIED', 'REJECTED', 'EXPIRED', 'CANCELLED', 'INVALIDATED') THEN NEW.occurred_at
      ELSE NULL END
  WHERE id = a.id;
  PERFORM set_config('levyrail.action_apply', 'off', true);
  -- 0057: a delegated action with a plan that ends UNKNOWN gets its first observation at once
  -- (ADR-007 §2.4 item 1), whatever made it UNKNOWN: expiry, revocation or a report.
  IF NEW.axis = 'execution' AND NEW.to_status = 'UNKNOWN' AND a.execution_mode = 'delegated'
     AND cardinality(coalesce(a.planned_checks, '{}'::text[])) > 0 THEN
    INSERT INTO public.jobs (id, org_id, kind, action_id, run_after)
      VALUES (gen_random_uuid(), a.org_id, 'reconcile', a.id, clock_timestamp())
      ON CONFLICT DO NOTHING;
  END IF;
  RETURN NEW;
END
$$;
