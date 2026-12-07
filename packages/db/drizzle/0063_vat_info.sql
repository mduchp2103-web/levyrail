CREATE TABLE "vat_checks" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"action_id" uuid NOT NULL,
	"attempt" integer NOT NULL,
	"result" text NOT NULL,
	"checked_at" timestamp with time zone NOT NULL,
	"consultation_number" text,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "vat_checks_action_id_attempt_key" UNIQUE("action_id","attempt"),
	CONSTRAINT "vat_checks_result_known" CHECK ("vat_checks"."result" IN ('valid', 'invalid', 'unavailable', 'invalid_format', 'not_supported')),
	CONSTRAINT "vat_checks_attempt_positive" CHECK ("vat_checks"."attempt" >= 1),
	CONSTRAINT "vat_checks_consultation_number" CHECK ("vat_checks"."consultation_number" IS NULL OR "vat_checks"."consultation_number" ~ '^[!-~]{1,64}$')
);
--> statement-breakpoint
CREATE TABLE "vat_info_blocks" (
	"action_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"org_id" uuid NOT NULL,
	"block" jsonb NOT NULL,
	"as_of" timestamp with time zone NOT NULL,
	"rates_snapshot_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "vat_info_blocks_action_id_version_pk" PRIMARY KEY("action_id","version"),
	CONSTRAINT "vat_info_blocks_version_positive" CHECK ("vat_info_blocks"."version" >= 1),
	CONSTRAINT "vat_info_blocks_block_object" CHECK (jsonb_typeof("vat_info_blocks"."block") = 'object'),
	CONSTRAINT "vat_info_blocks_rates_snapshot_id" CHECK ("vat_info_blocks"."rates_snapshot_id" ~ '^[!-~]{1,128}$')
);
--> statement-breakpoint
ALTER TABLE "jobs" DROP CONSTRAINT "jobs_kind_known";--> statement-breakpoint
ALTER TABLE "vat_checks" ADD CONSTRAINT "vat_checks_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vat_checks" ADD CONSTRAINT "vat_checks_action_id_actions_id_fk" FOREIGN KEY ("action_id") REFERENCES "public"."actions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vat_info_blocks" ADD CONSTRAINT "vat_info_blocks_action_id_actions_id_fk" FOREIGN KEY ("action_id") REFERENCES "public"."actions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vat_info_blocks" ADD CONSTRAINT "vat_info_blocks_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_kind_known" CHECK ("jobs"."kind" IN ('dispatch', 'reconcile', 'verify', 'token_expiry', 'expire', 'vat.info'));
--> statement-breakpoint
-- VAT information on the receipt (ADR-012 §2.3, §2.4; docs/debut/f7-vat-spec.md §4). vat_checks:
-- one row per VIES attempt of an action. vat_info_blocks: the versions of the block. Both are
-- append-only, read by org, and written only by vat_info_store() below. Neither holds the VAT
-- number (snapshot only) nor anything VIES says about the trader.
REVOKE ALL ON "vat_checks", "vat_info_blocks" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON "vat_checks", "vat_info_blocks" TO levyrail_app;
--> statement-breakpoint
ALTER TABLE "vat_checks" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "vat_info_blocks" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY vat_checks_read ON "vat_checks" FOR SELECT TO levyrail_app
  USING (app_org_visible(org_id));
--> statement-breakpoint
CREATE POLICY vat_info_blocks_read ON "vat_info_blocks" FOR SELECT TO levyrail_app
  USING (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER vat_checks_append_only BEFORE UPDATE OR DELETE ON "vat_checks"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER vat_checks_no_truncate BEFORE TRUNCATE ON "vat_checks"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER vat_info_blocks_append_only BEFORE UPDATE OR DELETE ON "vat_info_blocks"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER vat_info_blocks_no_truncate BEFORE TRUNCATE ON "vat_info_blocks"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER vat_checks_same_org BEFORE INSERT ON "vat_checks"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('action_id:actions');
--> statement-breakpoint
CREATE TRIGGER vat_info_blocks_same_org BEFORE INSERT ON "vat_info_blocks"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('action_id:actions');
--> statement-breakpoint
-- The settlement time of an action (ADR-012 §2.4): when its execution first became SUCCEEDED or
-- FAILED, on the database clock. Read from the append-only events, so it never changes; every
-- version of the block carries it as as_of. Null while the action has not settled.
CREATE FUNCTION vat_as_of(p_action uuid) RETURNS timestamptz
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT min(e.recorded_at) FROM public.action_events e
   WHERE e.action_id = p_action AND e.axis = 'execution'
     AND e.to_status IN ('SUCCEEDED', 'FAILED')
     AND public.app_org_visible(e.org_id);
$$;
--> statement-breakpoint
-- Settlement queues the job in the transaction that settles (hard rule 3): a trigger on the
-- action's events, so no path forgets (result report, resolution by a person, reconciliation).
-- Only for an action whose snapshot states VAT facts, and once: a second job is queued only by
-- vat_info_store() as a retry. The job is due from the settlement time (the event's recorded_at).
CREATE FUNCTION queue_vat_info() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.action_snapshots s
              WHERE s.action_id = NEW.action_id AND s.content ? 'vat')
     AND NOT EXISTS (SELECT 1 FROM public.jobs j
                      WHERE j.action_id = NEW.action_id AND j.kind = 'vat.info') THEN
    INSERT INTO public.jobs (id, org_id, kind, action_id, status, run_after, claims)
      VALUES (gen_random_uuid(), NEW.org_id, 'vat.info', NEW.action_id, 'queued', NEW.recorded_at, 0);
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER action_events_vat_info AFTER INSERT ON "action_events"
  FOR EACH ROW WHEN (NEW.axis = 'execution' AND NEW.to_status IN ('SUCCEEDED', 'FAILED'))
  EXECUTE FUNCTION queue_vat_info();
--> statement-breakpoint
-- A vat.info job exists only for a settled action whose snapshot states VAT facts: the runtime
-- role may insert jobs (0013), and a job of this kind for any other action would have a worker
-- compute a block for a sale that did not happen.
CREATE FUNCTION check_vat_info_job() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.actions a
                   JOIN public.action_snapshots s ON s.action_id = a.id
                  WHERE a.id = NEW.action_id AND a.execution_status IN ('SUCCEEDED', 'FAILED')
                    AND s.content ? 'vat') THEN
    RAISE EXCEPTION 'jobs: a vat.info job needs a settled action with VAT facts'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER jobs_vat_info_fits AFTER INSERT ON "jobs"
  FOR EACH ROW WHEN (NEW.kind = 'vat.info') EXECUTE FUNCTION check_vat_info_job();
--> statement-breakpoint
-- What the worker's vat.info job writes, in one transaction and only under its live claim
-- (ADR-012 §2.4): the VIES attempt when one was made (attempt = the next number), the next
-- version of the block when it differs from the latest one (same as_of, same rates snapshot),
-- and the end of the job. p_retry_after re-queues the job (VIES is a read: it may be retried)
-- when it is within 48 hours after as_of; later than that nothing is queued and the stored
-- block stands. The block is the caller's JSON (made by the pure package); only its form is
-- checked here. A claim that is not live raises and nothing is written.
CREATE FUNCTION vat_info_store(p_job uuid, p_claim_token uuid, p_action uuid, p_check_result text,
    p_checked_at timestamptz, p_consultation_number text, p_block jsonb, p_rates_snapshot_id text,
    p_retry_after timestamptz)
RETURNS TABLE (version integer, requeued boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o uuid := public.app_current_org_id();
  t timestamptz := clock_timestamp();
  v_as_of timestamptz;
  latest public.vat_info_blocks%ROWTYPE;
  v_attempt integer;
BEGIN
  PERFORM public.assert_job_claim(p_job, p_claim_token, 'vat.info', p_action, o, t);
  IF p_block IS NULL OR jsonb_typeof(p_block) <> 'object' THEN
    RAISE EXCEPTION 'vat_info: the block is an object' USING ERRCODE = 'check_violation';
  END IF;
  v_as_of := public.vat_as_of(p_action);
  IF v_as_of IS NULL THEN
    RAISE EXCEPTION 'vat_info: the action has not settled' USING ERRCODE = 'check_violation';
  END IF;
  IF p_check_result IS NOT NULL THEN
    SELECT coalesce(max(c.attempt), 0) + 1 INTO v_attempt FROM public.vat_checks c
      WHERE c.action_id = p_action;
    INSERT INTO public.vat_checks (id, org_id, action_id, attempt, result, checked_at,
        consultation_number, recorded_at)
      VALUES (gen_random_uuid(), o, p_action, v_attempt, p_check_result,
        coalesce(p_checked_at, t), p_consultation_number, t);
  END IF;
  SELECT b.* INTO latest FROM public.vat_info_blocks b
    WHERE b.action_id = p_action ORDER BY b.version DESC LIMIT 1;
  version := NULL;
  IF NOT FOUND THEN
    version := 1;
  ELSIF latest.block <> p_block THEN
    IF latest.rates_snapshot_id <> p_rates_snapshot_id THEN
      RAISE EXCEPTION 'vat_info: a later version keeps the rates snapshot of the first'
        USING ERRCODE = 'check_violation';
    END IF;
    version := latest.version + 1;
  END IF;
  IF version IS NOT NULL THEN
    INSERT INTO public.vat_info_blocks (action_id, version, org_id, block, as_of,
        rates_snapshot_id, created_at)
      VALUES (p_action, version, o, p_block, v_as_of, p_rates_snapshot_id, t);
  END IF;
  PERFORM set_config('levyrail.job_change', 'on', true);
  UPDATE public.jobs SET status = 'done', lease_until = NULL, claim_token = NULL WHERE id = p_job;
  PERFORM set_config('levyrail.job_change', 'off', true);
  requeued := p_retry_after IS NOT NULL AND p_retry_after <= v_as_of + interval '48 hours';
  IF requeued THEN
    INSERT INTO public.jobs (id, org_id, kind, action_id, status, run_after, claims)
      VALUES (gen_random_uuid(), o, 'vat.info', p_action, 'queued', p_retry_after, 0);
  END IF;
  RETURN NEXT;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION vat_as_of(uuid), queue_vat_info(), check_vat_info_job(),
  vat_info_store(uuid, uuid, uuid, text, timestamptz, text, jsonb, text, timestamptz) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION vat_as_of(uuid),
  vat_info_store(uuid, uuid, uuid, text, timestamptz, text, jsonb, text, timestamptz) TO levyrail_app;
