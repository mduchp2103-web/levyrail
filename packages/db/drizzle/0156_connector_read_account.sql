-- ADR-037 §2: the reading account of a connector read. A new column of verification_results, of the
-- row's own org (rule 2, the same-org trigger) and on connector_read rows only; record_verification
-- writes it from the check the worker sends. Rows written before this migration keep null.
ALTER TABLE "verification_results" ADD COLUMN "connector_account_id" uuid;--> statement-breakpoint
ALTER TABLE "verification_results" ADD CONSTRAINT "verification_results_connector_account_id_connector_accounts_id_fk" FOREIGN KEY ("connector_account_id") REFERENCES "public"."connector_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verification_results" ADD CONSTRAINT "verification_results_account_connector_read" CHECK ("verification_results"."connector_account_id" IS NULL OR "verification_results"."check" = 'connector_read');--> statement-breakpoint
-- Hand-written from here.
DROP TRIGGER verification_results_same_org ON "verification_results";
--> statement-breakpoint
CREATE TRIGGER verification_results_same_org BEFORE INSERT ON "verification_results"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('action_id:actions', 'connector_account_id:connector_accounts');
--> statement-breakpoint
-- The body of 0149 with one change: the insert names connector_account_id. Owner, grants (the
-- worker's EXECUTE of 0107) and search_path are kept by CREATE OR REPLACE.
CREATE OR REPLACE FUNCTION record_verification(p_job uuid, p_claim uuid, p_checks jsonb, p_now timestamptz)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_org uuid;
  v_action uuid;
  v_status text;
  v_execution text;
  v_plan text[];
  c jsonb;
  v_result text;
  v_evidence jsonb;
  v_held uuid;
  v_undo boolean;
  v_key text;
  v_id uuid;
  v_ids uuid[] := '{}';
  v_to text;
BEGIN
  IF p_job IS NULL OR p_claim IS NULL OR p_now IS NULL THEN
    RAISE EXCEPTION 'record_verification: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT j.org_id, j.action_id INTO v_org, v_action FROM public.jobs j WHERE j.id = p_job;
  -- Raises "not a live verify claim" for an unknown job, another kind, a lost or expired claim,
  -- and a job of an org the session may not see; locks the job row.
  PERFORM public.assert_job_claim(p_job, p_claim, 'verify', v_action, v_org, p_now);
  IF jsonb_typeof(p_checks) IS DISTINCT FROM 'array' OR jsonb_array_length(p_checks) = 0 THEN
    RAISE EXCEPTION 'record_verification: a verification needs at least one check'
      USING ERRCODE = 'check_violation';
  END IF;
  -- The lock of lockAction(): everything that moves this action waits here.
  PERFORM pg_advisory_xact_lock(hashtextextended(v_action::text, 0));
  SELECT a.verification_status, a.execution_status,
         CASE WHEN a.planned_checks IS NOT NULL THEN a.planned_checks
              WHEN a.target_kind = 'cms_post' THEN ARRAY['rest_readback', 'public_url']
              ELSE '{}'::text[] END,
         a.undoes_action_id IS NOT NULL
    INTO v_status, v_execution, v_plan, v_undo
    FROM public.actions a WHERE a.id = v_action AND a.org_id = v_org;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'record_verification: action not found for its verify job'
      USING ERRCODE = 'no_data_found';
  END IF;
  IF v_execution IS DISTINCT FROM 'SUCCEEDED' THEN
    RAISE EXCEPTION 'action %: verification needs execution SUCCEEDED', v_action
      USING ERRCODE = 'check_violation';
  END IF;
  FOR c IN SELECT e.value FROM jsonb_array_elements(p_checks) WITH ORDINALITY e ORDER BY e.ordinality LOOP
    v_result := c->>'result';
    v_evidence := c->'evidence';
    IF jsonb_typeof(c) IS DISTINCT FROM 'object' OR jsonb_typeof(v_evidence) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'record_verification: a check is an object with its evidence'
        USING ERRCODE = 'check_violation';
    END IF;
    -- One provider object verifies one action per org: a passed connector read of an object
    -- that already verified another action of this org is a mismatch.
    IF c->>'check' = 'connector_read' AND v_result = 'pass'
       AND jsonb_typeof(v_evidence->'provider') = 'string'
       AND jsonb_typeof(v_evidence->'object_id') = 'string' THEN
      -- An undo's key is `<object_id>#undo` (ADR-020 §3.2), as claim_connector_evidence_key.
      v_key := (v_evidence->>'object_id') || CASE WHEN v_undo THEN '#undo' ELSE '' END;
      PERFORM pg_advisory_xact_lock(hashtextextended(
        'connector:' || v_org::text || ':' || (v_evidence->>'provider') || ':' || v_key, 0));
      SELECT k.action_id INTO v_held FROM public.connector_evidence_keys k
        WHERE k.org_id = v_org AND k.provider = v_evidence->>'provider'
          AND k.object_id = v_key;
      IF FOUND AND v_held <> v_action THEN
        v_result := 'fail';
        v_evidence := v_evidence || '{"verdict": "mismatch", "failed": "object_reused"}'::jsonb;
      END IF;
    END IF;
    v_id := gen_random_uuid();
    -- ADR-037 §2: the account a connector read was made with, if the worker names one. The
    -- same-org trigger refuses another org's; the table's check refuses it on any other check.
    INSERT INTO public.verification_results
      (id, org_id, action_id, job_id, "check", result, address_class, evidence, checked_at,
       connector_account_id)
      VALUES (v_id, v_org, v_action, p_job, c->>'check', v_result, c->>'address_class', v_evidence,
              (c->>'checked_at')::timestamptz, (c->>'connector_account_id')::uuid);
    v_ids := v_ids || v_id;
  END LOOP;
  v_to := CASE
    WHEN EXISTS (SELECT 1 FROM public.verification_results r
                 WHERE r.id = ANY(v_ids) AND r.org_id = v_org AND r.result = 'fail') THEN 'FAILED'
    WHEN cardinality(v_plan) > 0 AND NOT EXISTS (
           SELECT 1 FROM unnest(v_plan) p
           WHERE NOT EXISTS (SELECT 1 FROM public.verification_results r
                             WHERE r.id = ANY(v_ids) AND r.org_id = v_org AND r."check" = p)
              OR EXISTS (SELECT 1 FROM public.verification_results r
                         WHERE r.id = ANY(v_ids) AND r.org_id = v_org AND r."check" = p
                           AND r.result <> 'pass')) THEN 'VERIFIED'
    ELSE 'UNKNOWN' END;
  INSERT INTO public.action_events
    (id, org_id, action_id, axis, from_status, to_status, actor_kind, actor_id, source, reason, data, occurred_at)
    VALUES (gen_random_uuid(), v_org, v_action, 'verification', v_status, v_to, 'system', NULL,
            'verifier', NULL, jsonb_build_object('results', to_jsonb(v_ids)), p_now);
  IF public.finish_job(p_job, 'done', p_claim) IS NOT TRUE THEN
    RAISE EXCEPTION 'job %: not a live verify claim for this token, action and org', p_job
      USING ERRCODE = 'lock_not_available';
  END IF;
  RETURN v_to;
END
$$;
