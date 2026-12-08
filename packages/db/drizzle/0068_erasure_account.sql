-- Custom SQL migration file, put your code below! ---- LEV-010 slice L3b (ADR-010 §2.4, §2.7, §2.9; docs/lev-010/spec-erasure.md §3, §5):
-- erase_account(), for the database owner only.
-- * The two guarded mutable tables get the same narrow exception as the ledgers (0067): while
--   levyrail.erasure is on and the row's org has its marker, a webhook endpoint may become
--   closed with the URL https://erased.invalid/<id>, and a connector account may become revoked
--   with the label erased and (a Shopify shop) the host erased-<id>.myshopify.com. Nothing else.
-- * erasure_apply() does the work on orgs that are already locked; erase_account() validates,
--   locks, refuses, and runs erasure_apply() once inside a block that is rolled back, to count.
--   A dry run stops there. A real run runs it a second time with those counts, which go into
--   erasure_requests (append-only, so they must be known when the row is inserted, and the row
--   must exist before the marker that refers to it). The counts of a dry run are therefore the
--   counts of the real run by construction, and the function fails if the two passes differ.
-- * Refusals raise and change nothing; a refused attempt is logged by the operator script, not
--   here (a row written before a RAISE is rolled back with it).
-- * Lock order (ADR-010 §2.8 as amended 7/12): the erasure lock of every org first, in id
--   order; then the person and org rows FOR NO KEY UPDATE (a writer waiting at the gate holds
--   FOR KEY SHARE on its org row: FOR UPDATE would deadlock with it); then the kill-switch hold
--   rows FOR SHARE; only then, in a later statement, the lock state is read. No row of jobs or
--   actions is locked or changed. No insert here passes the kill-switch gate.
CREATE OR REPLACE FUNCTION guard_webhook_endpoints() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'table % is append-only: % is not allowed', TG_TABLE_NAME, TG_OP
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF current_setting('levyrail.erasure', true) = 'on' THEN
    IF EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = OLD.org_id)
       AND NEW.url = 'https://erased.invalid/' || OLD.id::text AND NOT NEW.active
       AND (to_jsonb(NEW) - 'url' - 'active') = (to_jsonb(OLD) - 'url' - 'active') THEN
      RETURN NEW;
    END IF;
  END IF;
  IF current_setting('levyrail.webhook_active', true) IS DISTINCT FROM 'on'
     OR NEW.active = OLD.active
     OR NEW.id <> OLD.id OR NEW.org_id <> OLD.org_id OR NEW.url <> OLD.url
     OR NEW.secret_pii_id <> OLD.secret_pii_id OR NEW.event_types <> OLD.event_types
     OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'webhook_endpoints: the only allowed change is active, through set_webhook_endpoint_active()'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION guard_connector_account() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'connector_accounts: a row is never deleted' USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.revoked_at IS NOT NULL THEN
      RAISE EXCEPTION 'connector_accounts: a new account is live' USING ERRCODE = 'check_violation';
    END IF;
    IF (SELECT u.org_id FROM public.users u WHERE u.id = NEW.created_by_user_id) IS DISTINCT FROM NEW.org_id THEN
      PERFORM public.reject_cross_org('created_by_user_id');
    END IF;
    NEW.created_at := clock_timestamp();
    RETURN NEW;
  END IF;
  IF current_setting('levyrail.erasure', true) = 'on' THEN
    IF EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = OLD.org_id)
       AND NEW.label = 'erased'
       AND NEW.host IS NOT DISTINCT FROM (CASE WHEN OLD.host IS NULL THEN NULL
                                               ELSE 'erased-' || OLD.id::text || '.myshopify.com' END)
       AND NEW.revoked_at IS NOT NULL
       AND (OLD.revoked_at IS NULL
            OR (NEW.revoked_at = OLD.revoked_at AND NEW.revoked_by_user_id = OLD.revoked_by_user_id))
       AND (SELECT u.org_id FROM public.users u WHERE u.id = NEW.revoked_by_user_id) IS NOT DISTINCT FROM NEW.org_id
       AND (to_jsonb(NEW) - 'label' - 'host' - 'revoked_at' - 'revoked_by_user_id')
           = (to_jsonb(OLD) - 'label' - 'host' - 'revoked_at' - 'revoked_by_user_id') THEN
      RETURN NEW;
    END IF;
  END IF;
  IF OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL
     OR (to_jsonb(NEW) - 'revoked_at' - 'revoked_by_user_id')
        IS DISTINCT FROM (to_jsonb(OLD) - 'revoked_at' - 'revoked_by_user_id') THEN
    RAISE EXCEPTION 'connector_accounts: the only change is the revoke of a live account'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF (SELECT u.org_id FROM public.users u WHERE u.id = NEW.revoked_by_user_id) IS DISTINCT FROM NEW.org_id THEN
    PERFORM public.reject_cross_org('revoked_by_user_id');
  END IF;
  NEW.revoked_at := clock_timestamp();
  RETURN NEW;
END
$$;
--> statement-breakpoint
-- Internal: erases the person and the orgs, which the caller has locked and checked, and
-- returns the number of rows per class. p_counts is what goes into erasure_requests.
CREATE FUNCTION erasure_apply(p_person uuid, p_orgs uuid[], p_by text, p_reason text, p_counts jsonb)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  at timestamptz := clock_timestamp();
  was_org text := current_setting('app.org_id', true);
  mail text;
  req uuid := gen_random_uuid();
  o uuid;
  k uuid;
  r record;
  n bigint;
  c jsonb := '{}'::jsonb;
  keys bigint := 0;
  shredded bigint := 0;
BEGIN
  SELECT p.email INTO STRICT mail FROM public.people p WHERE p.id = p_person;

  -- Credentials and sign-in material.
  FOREACH o IN ARRAY p_orgs LOOP
    PERFORM set_config('app.org_id', o::text, true);
    FOR k IN SELECT a.id FROM public.api_keys a WHERE a.org_id = o AND a.revoked_at IS NULL ORDER BY a.id LOOP
      IF public.revoke_api_key(k, at) <> 'revoked' THEN
        RAISE EXCEPTION 'erase_account: key % was not revoked', k USING ERRCODE = 'internal_error';
      END IF;
      keys := keys + 1;
    END LOOP;
  END LOOP;
  c := c || jsonb_build_object('api_keys_revoked', keys);
  DELETE FROM public.sessions s WHERE s.org_id = ANY (p_orgs) OR s.person_id = p_person;
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('sessions_deleted', n);
  DELETE FROM public.magic_link_tokens m WHERE m.email = mail;
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('magic_links_deleted', n);

  -- Mutable content that needs no marker: stored responses go, a wallet is closed (its key
  -- stays, ADR-010 §2.9).
  DELETE FROM public.idempotency_keys i WHERE i.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('idempotency_keys_deleted', n);
  DELETE FROM public.connector_secrets s WHERE s.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('connector_secrets_deleted', n);
  UPDATE public.wallet_limits w
    SET max_per_payment = 0, max_per_day = 0, max_per_month = 0, allowed_recipients = '{}'::text[],
        updated_at = at
    WHERE w.org_id = ANY (p_orgs)
      AND (w.max_per_payment, w.max_per_day, w.max_per_month, w.allowed_recipients)
          IS DISTINCT FROM (0::numeric, 0::numeric, 0::numeric, '{}'::text[]);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('wallet_limits_closed', n);

  -- The record and the markers, then the content of the ledgers.
  INSERT INTO public.erasure_requests (id, person_id, org_ids, email_sha256, requested_by, reason, counts)
    VALUES (req, p_person, p_orgs, encode(sha256(convert_to(mail, 'UTF8')), 'hex'), p_by, p_reason, p_counts);
  INSERT INTO public.org_content_erasures (org_id, erased_at, erasure_request_id)
    SELECT x, at, req FROM unnest(p_orgs) AS x ORDER BY x;
  FOR r IN SELECT t.tbl, sum(t.rows)::bigint AS rows
             FROM unnest(p_orgs) AS x, LATERAL public.erasure_redact(x) AS t GROUP BY t.tbl ORDER BY t.tbl LOOP
    c := c || jsonb_build_object('content:' || r.tbl, r.rows);
  END LOOP;

  PERFORM set_config('levyrail.erasure', 'on', true);
  UPDATE public.webhook_endpoints w SET url = 'https://erased.invalid/' || w.id::text, active = false
    WHERE w.org_id = ANY (p_orgs)
      AND (w.active OR w.url <> 'https://erased.invalid/' || w.id::text);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('webhook_endpoints_closed', n);
  UPDATE public.connector_accounts a
    SET label = 'erased',
        host = CASE WHEN a.host IS NULL THEN NULL ELSE 'erased-' || a.id::text || '.myshopify.com' END,
        revoked_at = coalesce(a.revoked_at, at),
        revoked_by_user_id = coalesce(a.revoked_by_user_id, a.created_by_user_id)
    WHERE a.org_id = ANY (p_orgs)
      AND (a.revoked_at IS NULL OR a.label <> 'erased'
           OR a.host IS DISTINCT FROM (CASE WHEN a.host IS NULL THEN NULL
                                            ELSE 'erased-' || a.id::text || '.myshopify.com' END));
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('connector_accounts_closed', n);
  PERFORM set_config('levyrail.erasure', 'off', true);

  -- The vault: every subject key of the orgs is destroyed (a legal hold was refused before).
  FOREACH o IN ARRAY p_orgs LOOP
    PERFORM set_config('app.org_id', o::text, true);
    FOR k IN SELECT s.id FROM public.pii_subject_keys s
              WHERE s.org_id = o AND s.wrapped_dek IS NOT NULL ORDER BY s.id LOOP
      IF public.shred_pii_subject(k, p_by, p_reason, at) <> 'shredded' THEN
        RAISE EXCEPTION 'erase_account: subject key % was not shredded', k USING ERRCODE = 'internal_error';
      END IF;
      shredded := shredded + 1;
    END LOOP;
  END LOOP;
  PERFORM set_config('app.org_id', coalesce(was_org, ''), true);
  c := c || jsonb_build_object('pii_subjects_shredded', shredded);

  -- Identity.
  UPDATE public.people p SET email = 'erased+' || p.id::text || '@erased.invalid', deleted_at = at
    WHERE p.id = p_person;
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('people', n);
  UPDATE public.organizations g SET name = 'Erased account' WHERE g.id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('organizations', n);
  RETURN c;
END
$$;
--> statement-breakpoint
CREATE FUNCTION erase_account(p_person_id uuid, p_requested_by text, p_reason text, p_dry_run boolean DEFAULT true)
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
  SELECT coalesce(array_agg(g.id ORDER BY g.id), '{}') INTO orgs
    FROM public.organizations g
    WHERE g.id IN (SELECT u.org_id FROM public.users u WHERE u.person_id = p_person_id)
       OR g.parent_org_id IN (SELECT u.org_id FROM public.users u WHERE u.person_id = p_person_id);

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
  IF EXISTS (SELECT 1 FROM public.jobs j WHERE j.org_id = ANY (orgs) AND j.status IN ('queued', 'claimed'))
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
--> statement-breakpoint
REVOKE ALL ON FUNCTION erasure_apply(uuid, uuid[], text, text, jsonb),
  erase_account(uuid, text, text, boolean) FROM PUBLIC;
