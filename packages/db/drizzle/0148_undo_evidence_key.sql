-- ADR-020 §3.2, §5 test 28: the evidence key of an undo is `(org_id, provider, "<object_id>#undo")`,
-- so one reversal verifies one undo and never collides with its original's key. The adapter keeps
-- the provider's real object id in the evidence; the database derives the key from the action's
-- `undoes_action_id` (C3 and C1 on levyrail-ops #4, 7843650490). Both readers of the key change
-- together: the key writer of 0059 and the `object_reused` lookup of record_verification (0106)
-- (and settleConnectorObjects in packages/db/src/actions/connectors.ts, the same look in TS).
-- Bodies are copied from those migrations with only the key changed; CREATE OR REPLACE keeps each
-- function's owner and grants (0107).
CREATE OR REPLACE FUNCTION claim_connector_evidence_key() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  prov text;
  obj text;
  holder uuid;
BEGIN
  IF jsonb_typeof(NEW.evidence -> 'provider') = 'string' THEN prov := NEW.evidence ->> 'provider'; END IF;
  IF jsonb_typeof(NEW.evidence -> 'object_id') = 'string' THEN obj := NEW.evidence ->> 'object_id'; END IF;
  IF prov IS NULL OR obj IS NULL THEN
    RAISE EXCEPTION 'connector evidence: a pass names its provider and object_id'
      USING ERRCODE = 'check_violation';
  END IF;
  -- An undo verifies the reversal of the object, never the object itself: its key is
  -- `<object_id>#undo`, so it neither takes nor collides with its original's key (ADR-020 §3.2).
  IF EXISTS (SELECT 1 FROM public.actions a
              WHERE a.id = NEW.action_id AND a.org_id = NEW.org_id AND a.undoes_action_id IS NOT NULL) THEN
    obj := obj || '#undo';
  END IF;
  INSERT INTO public.connector_evidence_keys (org_id, provider, object_id, action_id, verification_result_id)
    VALUES (NEW.org_id, prov, obj, NEW.action_id, NEW.id)
    ON CONFLICT (org_id, provider, object_id) DO NOTHING;
  SELECT k.action_id INTO holder FROM public.connector_evidence_keys k
    WHERE k.org_id = NEW.org_id AND k.provider = prov AND k.object_id = obj;
  IF holder IS DISTINCT FROM NEW.action_id THEN
    RAISE EXCEPTION 'connector evidence: object_reused: this object already verified another action'
      USING ERRCODE = 'unique_violation';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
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
    INSERT INTO public.verification_results
      (id, org_id, action_id, job_id, "check", result, address_class, evidence, checked_at)
      VALUES (v_id, v_org, v_action, p_job, c->>'check', v_result, c->>'address_class', v_evidence,
              (c->>'checked_at')::timestamptz);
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
