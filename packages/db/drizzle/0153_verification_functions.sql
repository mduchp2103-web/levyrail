-- ADR-032 §3.2, §3.5, §3.9 (verify only), the db functions, part 1: the create and the claim.
-- * create_verification (the app, for the route of C2): one verification in `reading`, its
--   `verify_only.created` event and its queued read job, in one transaction (rule 3); a replay of
--   the same key gives the same row, a different body under the key is idempotency_key_mismatch.
--   The org is the session's (app_org_visible), the caller is the credential's agent and key or the
--   person, never a body (rule 2); the route's checks are held here as well.
-- * claim_verification_job (the worker): due jobs, with ADR-001a's lease and fencing token. A job
--   that was claimed five times and lost its lease each time ends its verification UNVERIFIABLE
--   with `read_failed` (§3.3), with no read and no pass (rule 6), rather than looping.
-- * app_org_visible answers false, never NULL, when the session has no org (default deny, rule 2):
--   with `app.org_id` unset, `NOT app_org_visible(x)` was NULL, and an IF on it in a definer
--   function (here and in 0010, 0011, 0012, 0033, 0124, 0137) did not refuse. RLS read NULL as
--   false already, so no policy changes.
-- Errors the route maps (SQLSTATE): LRV01 sandbox_not_verifiable, LRV02 invalid_since, LRV03
-- idempotency_key_mismatch, LRV04 insufficient_role; no_data_found for an unknown or foreign
-- account (404, the same answer for both).
CREATE OR REPLACE FUNCTION app_org_visible(target uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT coalesce(target = app_current_org_id()
    OR EXISTS (
      SELECT 1 FROM public.organizations o
      WHERE o.id = target AND o.parent_org_id = app_current_org_id()
    ), false)
$$;
--> statement-breakpoint
CREATE FUNCTION create_verification(
  p_id uuid, p_org uuid, p_agent uuid, p_key uuid, p_user uuid,
  p_type text, p_provider text, p_account uuid, p_object_id text, p_since timestamptz,
  p_tier text, p_wait text, p_external jsonb, p_idempotency_key text, p_request_sha256 text,
  p_expected_sha256 text, p_payload jsonb)
RETURNS TABLE (verification_id uuid, replay boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  now_ timestamptz := pg_catalog.clock_timestamp();
  stored_key text;
  got uuid;
  got_sha text;
BEGIN
  IF public.app_org_visible(p_org) IS NOT TRUE THEN
    RAISE EXCEPTION 'organization % not found', p_org USING ERRCODE = 'no_data_found';
  END IF;
  IF p_idempotency_key IS NULL OR p_request_sha256 IS NULL THEN
    RAISE EXCEPTION 'create_verification: the idempotency key and the request hash are required'
      USING ERRCODE = 'not_null_violation';
  END IF;
  -- The caller (§3.2): an agent with its own live key, or a person of the org whose role is
  -- approver or above, with a session (no key) or a live human key of their own.
  IF p_agent IS NOT NULL THEN
    IF p_user IS NOT NULL OR p_key IS NULL OR NOT EXISTS (
         SELECT 1 FROM public.api_keys k
          WHERE k.id = p_key AND k.org_id = p_org AND k.agent_id = p_agent
            AND k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at > now_)) THEN
      RAISE EXCEPTION 'create_verification: not a live key of this agent' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF EXISTS (SELECT 1 FROM public.api_keys k WHERE k.id = p_key AND k.sandbox) THEN
      RAISE EXCEPTION 'sandbox_not_verifiable' USING ERRCODE = 'LRV01';
    END IF;
    stored_key := p_idempotency_key;
  ELSE
    IF p_user IS NULL OR NOT EXISTS (
         SELECT 1 FROM public.users u WHERE u.id = p_user AND u.org_id = p_org AND u.person_id IS NOT NULL) THEN
      RAISE EXCEPTION 'create_verification: not a person of this organization' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = p_user AND u.role IN ('approver', 'admin', 'owner')) THEN
      RAISE EXCEPTION 'insufficient_role' USING ERRCODE = 'LRV04';
    END IF;
    IF p_key IS NOT NULL AND NOT EXISTS (
         SELECT 1 FROM public.api_keys k
          WHERE k.id = p_key AND k.org_id = p_org AND k.user_id = p_user
            AND k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at > now_)) THEN
      RAISE EXCEPTION 'create_verification: not a live key of this person' USING ERRCODE = 'insufficient_privilege';
    END IF;
    stored_key := 'user:' || p_user::text || ':' || p_idempotency_key;
  END IF;
  -- A replay is answered before the checks that time or the account may change since the first
  -- call (spec §1.6): the same body gives the same row, another is idempotency_key_mismatch.
  SELECT v.id, v.request_sha256 INTO got, got_sha FROM public.verifications v
   WHERE v.org_id = p_org AND v.idempotency_key = stored_key AND v.agent_id IS NOT DISTINCT FROM p_agent;
  IF got IS NOT NULL THEN
    IF got_sha IS DISTINCT FROM p_request_sha256 THEN
      RAISE EXCEPTION 'idempotency_key_mismatch' USING ERRCODE = 'LRV03';
    END IF;
    verification_id := got; replay := true;
    RETURN NEXT;
    RETURN;
  END IF;
  -- The account (F1 §5): the org's own, of the type's provider; another org's answers as unknown.
  IF p_account IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM public.connector_accounts c
        WHERE c.id = p_account AND c.org_id = p_org AND c.provider = p_provider) THEN
    RAISE EXCEPTION 'connector account % not found', p_account USING ERRCODE = 'no_data_found';
  END IF;
  -- `since` (§3.2): at most 7 days before the database clock and 60 seconds after it.
  IF p_since IS NULL OR p_since < now_ - interval '7 days' OR p_since > now_ + interval '60 seconds' THEN
    RAISE EXCEPTION 'invalid_since' USING ERRCODE = 'LRV02';
  END IF;
  IF p_agent IS NOT NULL THEN
    INSERT INTO public.verifications AS v (id, org_id, agent_id, api_key_id, created_by_user_id, type, provider,
        account_id, object_id, since, tier, wait, external, idempotency_key, request_sha256, expected_sha256,
        payload, state, created_at)
      VALUES (p_id, p_org, p_agent, p_key, NULL, p_type, p_provider, p_account, p_object_id, p_since,
        p_tier, p_wait, p_external, stored_key, p_request_sha256, p_expected_sha256, p_payload, 'reading', now_)
      ON CONFLICT (org_id, agent_id, idempotency_key) WHERE agent_id IS NOT NULL DO NOTHING
      RETURNING v.id INTO got;
  ELSE
    INSERT INTO public.verifications AS v (id, org_id, agent_id, api_key_id, created_by_user_id, type, provider,
        account_id, object_id, since, tier, wait, external, idempotency_key, request_sha256, expected_sha256,
        payload, state, created_at)
      VALUES (p_id, p_org, NULL, p_key, p_user, p_type, p_provider, p_account, p_object_id, p_since,
        p_tier, p_wait, p_external, stored_key, p_request_sha256, p_expected_sha256, p_payload, 'reading', now_)
      ON CONFLICT (org_id, idempotency_key) WHERE agent_id IS NULL AND idempotency_key IS NOT NULL DO NOTHING
      RETURNING v.id INTO got;
  END IF;
  IF got IS NULL THEN
    -- A concurrent first call with the same key won the insert: a replay, or a mismatch.
    SELECT v.id, v.request_sha256 INTO got, got_sha FROM public.verifications v
     WHERE v.org_id = p_org AND v.idempotency_key = stored_key
       AND v.agent_id IS NOT DISTINCT FROM p_agent;
    IF got_sha IS DISTINCT FROM p_request_sha256 THEN
      RAISE EXCEPTION 'idempotency_key_mismatch' USING ERRCODE = 'LRV03';
    END IF;
    verification_id := got; replay := true;
    RETURN NEXT;
    RETURN;
  END IF;
  -- The event holds ids and codes only: never the caller's content (it is kept on erasure).
  INSERT INTO public.verification_events (id, org_id, verification_id, type, data, occurred_at)
    VALUES (pg_catalog.gen_random_uuid(), p_org, got, 'verify_only.created',
            pg_catalog.jsonb_build_object('tier', p_tier, 'wait', p_wait), now_);
  INSERT INTO public.verification_jobs (id, org_id, verification_id, status, run_after, claims, created_at)
    VALUES (pg_catalog.gen_random_uuid(), p_org, got, 'queued', now_, 0, now_);
  verification_id := got; replay := false;
  RETURN NEXT;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION create_verification(uuid, uuid, uuid, uuid, uuid, text, text, uuid, text, timestamptz,
  text, text, jsonb, text, text, text, jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION create_verification(uuid, uuid, uuid, uuid, uuid, text, text, uuid, text, timestamptz,
  text, text, jsonb, text, text, text, jsonb) TO levyrail_app;
--> statement-breakpoint
-- The verdict a lost read ends in: UNVERIFIABLE `read_failed`, with its event, the job done. Only
-- for a verification still reading (a verdict is written once).
CREATE FUNCTION verification_give_up(p_job uuid) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  j public.verification_jobs%ROWTYPE;
BEGIN
  SELECT * INTO j FROM public.verification_jobs WHERE id = p_job FOR UPDATE;
  UPDATE public.verification_jobs
     SET status = CASE WHEN j.status = 'claimed' THEN 'done' ELSE 'cancelled' END,
         lease_until = NULL, claim_token = NULL
   WHERE id = p_job;
  UPDATE public.verifications
     SET state = 'done', verdict = 'UNVERIFIABLE', code = 'read_failed', payload = NULL
   WHERE id = j.verification_id AND state = 'reading';
  IF FOUND THEN
    INSERT INTO public.verification_events (id, org_id, verification_id, type, data, occurred_at)
      VALUES (pg_catalog.gen_random_uuid(), j.org_id, j.verification_id, 'verify_only.completed',
              '{"verdict":"UNVERIFIABLE","code":"read_failed"}'::jsonb, pg_catalog.clock_timestamp());
  END IF;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION verification_give_up(uuid) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION claim_verification_job(p_limit integer, p_lease_seconds integer)
RETURNS TABLE (job_id uuid, claim_token uuid, lease_until timestamptz, claims integer,
               verification_id uuid, org_id uuid, type text, provider text, account_id uuid,
               object_id text, since timestamptz, tier text, payload jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  j public.verification_jobs%ROWTYPE;
  v public.verifications%ROWTYPE;
  now_ timestamptz := pg_catalog.clock_timestamp();
  lease timestamptz;
  token uuid;
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100
     OR p_lease_seconds IS NULL OR p_lease_seconds NOT BETWEEN 1 AND 600 THEN
    RAISE EXCEPTION 'claim_verification_job: limit 1-100, lease 1-600 s' USING ERRCODE = 'check_violation';
  END IF;
  lease := now_ + pg_catalog.make_interval(secs => p_lease_seconds);
  FOR j IN
    SELECT * FROM public.verification_jobs x
     WHERE (x.status = 'queued' AND x.run_after <= now_)
        OR (x.status = 'claimed' AND x.lease_until <= now_)
     ORDER BY x.run_after, x.id
     LIMIT p_limit
     FOR UPDATE OF x SKIP LOCKED
  LOOP
    IF j.claims >= 5 THEN
      PERFORM public.verification_give_up(j.id);
      CONTINUE;
    END IF;
    token := pg_catalog.gen_random_uuid();
    UPDATE public.verification_jobs x
       SET status = 'claimed', lease_until = lease, claim_token = token, claims = j.claims + 1
     WHERE x.id = j.id;
    SELECT * INTO v FROM public.verifications y WHERE y.id = j.verification_id;
    job_id := j.id; claim_token := token; lease_until := lease; claims := j.claims + 1;
    verification_id := v.id; org_id := v.org_id; type := v.type; provider := v.provider;
    account_id := v.account_id; object_id := v.object_id; since := v.since; tier := v.tier;
    payload := v.payload;
    RETURN NEXT;
  END LOOP;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION claim_verification_job(integer, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION claim_verification_job(integer, integer) TO levyrail_worker;
