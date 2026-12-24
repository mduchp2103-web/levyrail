-- ADR-037 §2, "A later revoke or reconnect does not end the page", and §6 point 4: when the owner or
-- an admin revokes a connector account, the dashboard shows how many public links rest on it and
-- may withdraw them as well (off by default). No table changes; four functions.
-- * A page rests on an account when the latest verification of its action cites a passed
--   connector_read that 0157's gate (b) counts with that account: the recorded reading account (0156) when it is of the action's org and the type's
--   provider, live at the read and of the action's host (or bound to its Teams team then); for a row
--   with no recorded account, the one such account live at the read, for a read of the type's own
--   provider (its evidence's). A recorded account that gate
--   (b) would not count makes no page rest on it. The conditions are 0157's, written once more here
--   as one predicate for both kinds of row (0157 is merged and never edited).
-- * The org is the session's (app_current_org_id), never an argument (hard rule 2). Another org's
--   account and an unknown id are the same 0.
-- * The count, and the set withdrawn, is of the pages whose latest publication row is public, even
--   one no longer served (an ineligible action's): withdrawing it is harmless. The set is as of the
--   call: a publish that commits after the list is built stays public (ADR-037 §2: a page is
--   withdrawn only by a person's choice, and that choice was made before it).
-- * The withdrawal is set_receipt_publication(..., false) of 0097 for each such action: the same
--   append-only row, the same checks and the same lock of the action row. Only an owner or admin of
--   the session's org may call it (ADR-017 §2.2, the role of the publication route).
-- * record_verification (body of 0156, one block added): a connector read's reading account must
--   also be of the read's provider, the `provider` of its evidence; another provider's account is
--   refused as another org's is (cross-tenant reference on connector_account_id).
-- * A correction of 0130's comment: the latest-event reads of receipt_unsigned_reason and
--   receipt_payload_core can take a bitmap plan that fetches all of the action's own events under
--   thin statistics (still per action), so "one event under any statistics" overstated it.
--
-- receipt_reading_accounts: the accounts a receipt's connector reads rest on. Internal: it reads
-- the action of any org, so no runtime role may call it.
CREATE FUNCTION receipt_reading_accounts(p_action uuid) RETURNS SETOF uuid
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  a record;
  ev record;
  ids uuid[];
  site text;
BEGIN
  SELECT x.id, x.org_id, split_part(x.type, '.', 1) AS provider INTO a
    FROM public.actions x WHERE x.id = p_action;
  IF NOT FOUND THEN RETURN; END IF;
  -- As 0157: the host of a per-host provider, from the action's own snapshot.
  IF a.provider IN ('woocommerce', 'discord', 'search_console', 'teams') THEN
    SELECT CASE a.provider
             WHEN 'woocommerce' THEN s.content->'payload'->>'store'
             WHEN 'discord' THEN s.content->'payload'->>'guild_id'
             WHEN 'search_console' THEN s.content->'payload'->>'site_url'
             WHEN 'teams' THEN s.content->'payload'->>'team_id'
           END INTO site
      FROM public.action_snapshots s
      WHERE s.action_id = a.id AND s.org_id = a.org_id;
  END IF;
  SELECT e.data INTO ev
    FROM public.action_events e
    WHERE e.action_id = a.id AND e.org_id = a.org_id AND e.axis = 'verification'
    ORDER BY e.seq DESC LIMIT 1;
  IF NOT FOUND OR jsonb_typeof(ev.data->'results') IS DISTINCT FROM 'array'
     OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(ev.data->'results') v
                WHERE v !~ '^[0-9a-fA-F]{8}-([0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$') THEN
    RETURN;
  END IF;
  SELECT coalesce(array_agg(DISTINCT v::uuid), '{}') INTO ids
    FROM jsonb_array_elements_text(ev.data->'results') v;
  -- One predicate for both kinds of row, so they cannot drift: the accounts 0157's gate (b) would
  -- accept for the read (of the action's org and the type's provider, live at the read, of the
  -- action's host or bound to its Teams team then), narrowed to the recorded account when the row
  -- has one. The row rests on an account when exactly one is left; a row with no recorded account
  -- only for a read of the type's own provider (as 0157, which asks it of that row only).
  RETURN QUERY
    SELECT d.id
      FROM public.verification_results r
      CROSS JOIN LATERAL (
        SELECT c.id, count(*) OVER () AS k
          FROM public.connector_accounts c
         WHERE (r.connector_account_id IS NULL OR c.id = r.connector_account_id)
           AND c.org_id = a.org_id AND c.provider = a.provider
           AND c.created_at <= r.checked_at
           AND (c.revoked_at IS NULL OR c.revoked_at > r.checked_at)
           AND CASE
             WHEN a.provider IN ('woocommerce', 'discord', 'search_console') THEN c.host = site
             WHEN a.provider = 'teams' THEN EXISTS (
               SELECT 1 FROM public.connector_account_objects o
                WHERE o.account_id = c.id AND o.org_id = a.org_id
                  AND o.provider = 'teams' AND o.host = c.host AND o.object_id = site
                  AND o.created_at <= r.checked_at
                  AND (o.released_at IS NULL OR o.released_at > r.checked_at))
             ELSE true
           END) d
     WHERE r.id = ANY (ids) AND r.action_id = a.id AND r.org_id = a.org_id
       AND r."check" = 'connector_read' AND r.result = 'pass'
       AND (r.connector_account_id IS NOT NULL OR r.evidence->>'provider' = a.provider)
       AND d.k = 1;
END
$$;
--> statement-breakpoint
-- connector_account_link_actions: the session org's actions whose current publication (the latest
-- row) is public and whose receipt rests on p_account, an account of that org. Internal.
CREATE FUNCTION connector_account_link_actions(p_account uuid) RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT p.action_id
    FROM public.receipt_publications p
   WHERE p.org_id = public.app_current_org_id() AND p.public
     AND p.seq = (SELECT max(q.seq) FROM public.receipt_publications q WHERE q.action_id = p.action_id)
     AND EXISTS (SELECT 1 FROM public.connector_accounts c
                  WHERE c.id = p_account AND c.org_id = p.org_id)
     AND p_account IN (SELECT public.receipt_reading_accounts(p.action_id));
$$;
--> statement-breakpoint
-- connector_account_public_links: how many public links of the session's org rest on p_account.
-- Another org's account, an unknown id and a session with no org: 0.
CREATE FUNCTION connector_account_public_links(p_account uuid) RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT count(*)::integer FROM public.connector_account_link_actions(p_account);
$$;
--> statement-breakpoint
-- withdraw_connector_account_links: withdraws, as p_user, every public link of the session's org
-- resting on p_account; returns how many. Each action row is locked (in id order) and its latest
-- row read again under the lock before set_receipt_publication writes the withdrawal, so the count
-- is of rows written and a second call returns 0. Refused, writing nothing: p_user not a user of
-- the session's org (set_receipt_publication's error), or not its owner or an admin. The users row
-- is taken FOR SHARE, as in check_admin_actor (0111), so a concurrent change of role waits.
CREATE FUNCTION withdraw_connector_account_links(p_user uuid, p_account uuid) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o uuid := public.app_current_org_id();
  r text;
  x uuid;
  n integer := 0;
BEGIN
  IF o IS NULL OR p_user IS NULL
     OR NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = p_user AND u.org_id = o) THEN
    RAISE EXCEPTION 'receipt publication: the actor is not a user of the organization of this session'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT u.role INTO r FROM public.users u WHERE u.id = p_user AND u.org_id = o FOR SHARE;
  IF r IS NULL OR r NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'receipt publication: only an owner or admin of this org may withdraw a public receipt'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  FOR x IN SELECT l FROM public.connector_account_link_actions(p_account) l ORDER BY l LOOP
    PERFORM 1 FROM public.actions a WHERE a.id = x AND a.org_id = o FOR UPDATE;
    IF (SELECT p.public FROM public.receipt_publications p
         WHERE p.action_id = x AND p.org_id = o ORDER BY p.seq DESC LIMIT 1) IS TRUE THEN
      PERFORM public.set_receipt_publication(x, p_user, false, NULL);
      n := n + 1;
    END IF;
  END LOOP;
  RETURN n;
END
$$;
--> statement-breakpoint
-- The body of 0156 with one block added (above the insert). Owner, grants and search_path are kept
-- by CREATE OR REPLACE.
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
    -- 0159: a reading account is also of the read's own provider (its evidence's, when it names
    -- one), refused as an account of another org is (0156's same-org trigger). With no provider
    -- the account is recorded; gate (b) still needs it of the type's provider.
    IF c->>'check' = 'connector_read' AND c->>'connector_account_id' IS NOT NULL
       AND v_evidence->>'provider' IS NOT NULL
       AND (SELECT ca.provider FROM public.connector_accounts ca
             WHERE ca.id = (c->>'connector_account_id')::uuid) IS DISTINCT FROM v_evidence->>'provider' THEN
      PERFORM public.reject_cross_org('connector_account_id');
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
--> statement-breakpoint
REVOKE ALL ON FUNCTION receipt_reading_accounts(uuid), connector_account_link_actions(uuid),
  connector_account_public_links(uuid), withdraw_connector_account_links(uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION connector_account_public_links(uuid),
  withdraw_connector_account_links(uuid, uuid) TO levyrail_app;
