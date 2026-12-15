ALTER TABLE "jobs" DROP CONSTRAINT "jobs_kind_known";--> statement-breakpoint
DROP INDEX "jobs_one_open_per_action_kind";--> statement-breakpoint
CREATE UNIQUE INDEX "jobs_one_queued_receipt_job" ON "jobs" USING btree ("action_id","kind") WHERE "jobs"."status" = 'queued' AND "jobs"."kind" IN ('receipt_sign', 'receipt_resign');--> statement-breakpoint
CREATE UNIQUE INDEX "jobs_one_open_per_action_kind" ON "jobs" USING btree ("action_id","kind") WHERE "jobs"."status" IN ('queued', 'claimed') AND "jobs"."kind" NOT IN ('receipt_sign', 'receipt_resign');--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_kind_known" CHECK ("jobs"."kind" IN ('dispatch', 'reconcile', 'verify', 'token_expiry', 'expire', 'vat.info', 'receipt_sign', 'receipt_resign'));--> statement-breakpoint
-- Hand-written from here. ADR-018a §2.5, §2.8 (PR 2a of §5 item 2): the signing jobs. Every change
-- of a signed field enqueues one receipt_sign job in its own transaction; the worker that will
-- sign them comes later (record_receipt_signature in PR 2b, the signer in PR 3). Until then jobs
-- of these kinds wait queued: the worker does not claim kinds it does not pass to claim_jobs.
--
-- The enqueue: after an execution event that ends the attempt (SUCCEEDED, FAILED, UNKNOWN), every
-- verification conclusion (VERIFIED, FAILED, UNKNOWN), and every execution report (note_execution_
-- report sets evidence_level without an event). Not for a sandbox action or an erased org's action.
-- At most one queued job per action and kind: a second change while one is queued is covered by
-- it (ON CONFLICT DO NOTHING); one that arrives while a job is claimed queues a new one, so the
-- change is never lost and never fails the transaction that made it.
CREATE FUNCTION queue_receipt_sign() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  INSERT INTO public.jobs (id, org_id, kind, action_id, run_after)
    SELECT gen_random_uuid(), a.org_id, 'receipt_sign', a.id, pg_catalog.clock_timestamp()
      FROM public.actions a
     WHERE a.id = NEW.action_id AND a.sandbox IS FALSE
       AND NOT EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = a.org_id)
    ON CONFLICT DO NOTHING;
  RETURN NULL;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION queue_receipt_sign() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER action_events_receipt_sign AFTER INSERT ON "action_events"
  FOR EACH ROW WHEN ((NEW.axis = 'execution' AND NEW.to_status IN ('SUCCEEDED', 'FAILED', 'UNKNOWN'))
                  OR (NEW.axis = 'verification' AND NEW.to_status IN ('VERIFIED', 'FAILED', 'UNKNOWN')))
  EXECUTE FUNCTION queue_receipt_sign();
--> statement-breakpoint
CREATE TRIGGER execution_reports_receipt_sign AFTER INSERT ON "execution_reports"
  FOR EACH ROW EXECUTE FUNCTION queue_receipt_sign();
--> statement-breakpoint
-- finish_job (0013) with one rule added: a signing job is finished only by its claim holder, so
-- no session (an API session of the org included) can drop a signing by finishing or cancelling
-- the queued job. A refused finish changes nothing and returns false, as an unknown job does.
CREATE OR REPLACE FUNCTION finish_job(p_job uuid, p_status text, p_token uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE n integer;
BEGIN
  IF p_status NOT IN ('done', 'cancelled') THEN
    RAISE EXCEPTION 'finish_job: status must be done or cancelled' USING ERRCODE = 'check_violation';
  END IF;
  PERFORM set_config('levyrail.job_change', 'on', true);
  UPDATE jobs SET status = p_status, lease_until = NULL, claim_token = NULL
    WHERE id = p_job AND app_org_visible(org_id)
      AND ((status = 'queued' AND kind NOT IN ('receipt_sign', 'receipt_resign'))
           OR (status = 'claimed' AND claim_token = p_token));
  GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM set_config('levyrail.job_change', 'off', true);
  RETURN n = 1;
END
$$;
--> statement-breakpoint
-- defer_job (§2.5): a claimed signing job goes back to queued with a later run_after (the key is
-- unusable), the only way a claimed job returns to queued. It locks the action row first, which
-- every writer that enqueues holds while it commits, then looks for a queued job of the same kind
-- in a later statement (a fresh snapshot): if one is there, the claimed job ends as done instead,
-- since the queued one covers it and the one-queued index would refuse a second. Returns
-- 'deferred' or 'done'. Only the worker may run it.
CREATE FUNCTION defer_job(p_job uuid, p_claim uuid, p_run_after timestamptz) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  j public.jobs%ROWTYPE;
BEGIN
  SELECT * INTO j FROM public.jobs WHERE id = p_job;
  IF NOT FOUND OR j.kind NOT IN ('receipt_sign', 'receipt_resign') THEN
    RAISE EXCEPTION 'defer_job: only a signing job is deferred' USING ERRCODE = 'check_violation';
  END IF;
  PERFORM public.assert_job_claim(p_job, p_claim, j.kind, j.action_id, j.org_id,
    pg_catalog.clock_timestamp());
  IF p_run_after IS NULL OR p_run_after <= pg_catalog.clock_timestamp() THEN
    RAISE EXCEPTION 'defer_job: run_after must be in the future' USING ERRCODE = 'check_violation';
  END IF;
  PERFORM 1 FROM public.actions a WHERE a.id = j.action_id FOR UPDATE;
  PERFORM set_config('levyrail.job_change', 'on', true);
  IF EXISTS (SELECT 1 FROM public.jobs q
              WHERE q.action_id = j.action_id AND q.kind = j.kind AND q.status = 'queued') THEN
    UPDATE public.jobs SET status = 'done', lease_until = NULL, claim_token = NULL
     WHERE id = p_job;
    PERFORM set_config('levyrail.job_change', 'off', true);
    RETURN 'done';
  END IF;
  UPDATE public.jobs SET status = 'queued', lease_until = NULL, claim_token = NULL,
         run_after = p_run_after
   WHERE id = p_job;
  PERFORM set_config('levyrail.job_change', 'off', true);
  RETURN 'deferred';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION defer_job(uuid, uuid, timestamptz) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION defer_job(uuid, uuid, timestamptz) TO levyrail_worker;
--> statement-breakpoint
-- erase_account (0108) with one change (§2.8): a queued or claimed signing job does not block an
-- erasure (signing may be off for days). The erasure does not touch jobs; the worker ends such a
-- job once it finds the org erased.
CREATE OR REPLACE FUNCTION erase_account(p_person_id uuid, p_requested_by text, p_reason text, p_dry_run boolean DEFAULT true)
RETURNS TABLE (class text, rows bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  orgs uuid[];
  o uuid;
  gone timestamptz;
  counts jsonb;
  again jsonb;
BEGIN
  IF NOT public.kill_switch_note_ok(p_requested_by, 200) OR NOT public.kill_switch_note_ok(p_reason, 200) THEN
    RAISE EXCEPTION 'erase_account: requested_by and reason are required (1 to 200 characters, not blank, no API key or long token)'
      USING ERRCODE = 'check_violation';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'erase_account: under READ COMMITTED only' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_person_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.people p WHERE p.id = p_person_id) THEN
    RAISE EXCEPTION 'erase_account: no_such_person' USING ERRCODE = 'no_data_found';
  END IF;
  -- 0108: the roots are erasure_roots (A and B), not only A.
  SELECT coalesce(array_agg(g.id ORDER BY g.id), '{}') INTO orgs
    FROM public.organizations g
    WHERE g.id IN (SELECT r.org_id FROM public.erasure_roots(p_person_id) r)
       OR g.parent_org_id IN (SELECT r.org_id FROM public.erasure_roots(p_person_id) r);

  FOREACH o IN ARRAY orgs LOOP
    PERFORM public.erasure_lock(o);
  END LOOP;
  PERFORM 1 FROM public.people p WHERE p.id = p_person_id FOR NO KEY UPDATE;
  PERFORM 1 FROM public.organizations g WHERE g.id = ANY (orgs) ORDER BY g.id FOR NO KEY UPDATE;
  PERFORM 1 FROM public.kill_switch_locks l
    WHERE l.scope_key IN (SELECT 'org:' || x::text FROM unnest(orgs) AS x) ORDER BY l.scope_key FOR SHARE;

  -- Everything below reads after the locks.
  SELECT p.deleted_at INTO gone FROM public.people p WHERE p.id = p_person_id;
  IF gone IS NOT NULL THEN
    RETURN QUERY SELECT e.key, e.value::bigint
      FROM (SELECT q.counts FROM public.erasure_requests q WHERE q.person_id = p_person_id
            ORDER BY q.created_at DESC LIMIT 1) AS last, LATERAL jsonb_each_text(last.counts) AS e
      ORDER BY e.key;
    RETURN;
  END IF;
  IF cardinality(orgs) = 0 THEN
    RAISE EXCEPTION 'erase_account: no_such_person' USING ERRCODE = 'no_data_found';
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(orgs) AS x WHERE NOT public.org_locked(x)) THEN
    RAISE EXCEPTION 'erase_account: account_not_locked' USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF EXISTS (SELECT 1 FROM public.users u
              WHERE u.org_id = ANY (orgs) AND u.person_id IS NOT NULL AND u.person_id <> p_person_id) THEN
    RAISE EXCEPTION 'erase_account: refused_shared_account' USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF EXISTS (SELECT 1 FROM public.legal_holds h
              WHERE h.org_id = ANY (orgs) AND h.held_from <= clock_timestamp()
                AND (h.held_until IS NULL OR h.held_until > clock_timestamp())) THEN
    RAISE EXCEPTION 'erase_account: refused_legal_hold' USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF EXISTS (SELECT 1 FROM public.jobs j WHERE j.org_id = ANY (orgs) AND j.status IN ('queued', 'claimed')
                AND j.kind NOT IN ('receipt_sign', 'receipt_resign'))
     OR EXISTS (SELECT 1 FROM public.actions a
                 WHERE a.org_id = ANY (orgs) AND a.execution_status IN ('QUEUED', 'DISPATCHING', 'UNKNOWN')) THEN
    RAISE EXCEPTION 'erase_account: refused_active_actions' USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;

  BEGIN
    counts := public.erasure_apply(p_person_id, orgs, p_requested_by, p_reason, '{}'::jsonb);
    RAISE EXCEPTION 'erase_account: counted' USING ERRCODE = 'LRE02';
  EXCEPTION WHEN SQLSTATE 'LRE02' THEN
    NULL;
  END;
  IF NOT p_dry_run THEN
    again := public.erasure_apply(p_person_id, orgs, p_requested_by, p_reason, counts);
    IF again IS DISTINCT FROM counts THEN
      RAISE EXCEPTION 'erase_account: the counted and the real pass differ' USING ERRCODE = 'internal_error';
    END IF;
  END IF;
  RETURN QUERY SELECT e.key, e.value::bigint FROM jsonb_each_text(counts) AS e ORDER BY e.key;
END
$$;
