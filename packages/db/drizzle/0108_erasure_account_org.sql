-- #1297 (R5): erase_account also erases the person's account org.
--
-- Sign-up (sign_in_with_magic_link, 0072) puts the person's user in a client org (kind
-- 'seller') whose parent is the account org (kind 'platform', named "<local part>'s account").
-- 0068 erased the orgs where the person has a user plus their children, so the account org,
-- the parent, was never in the set and kept a name made from the address.
--
-- erasure_roots(person) returns the roots of the set: the orgs where the person has a user (A)
-- and the account orgs that are parents of A where no other person has a user in the account
-- org or any of its children (B). The set is the roots and their children. An account org with
-- another person in itself or any child is the shared case of ADR-017a §2.7 and is left out.
-- Every check after the locks (account_not_locked, refused_shared_account, legal hold, active
-- actions) runs on the larger set.
--
-- The operator locks the roots before erasing: lock_account of a root locks it and its
-- children (0042), which is exactly the set. infra/ops/erase-account.sh must lock the rows of
-- erasure_roots (C2, issue #1305; 0108 is not deployed before it). Until then it locks only A,
-- and erase_account refuses a signed-up person with account_not_locked (fails closed).
--
-- erase_account: signature, results, errors and lock order are those of 0068; only the lines
-- marked 0108 change. CREATE OR REPLACE keeps the owner and the REVOKE of 0068.
CREATE FUNCTION erasure_roots(p_person_id uuid)
RETURNS TABLE (org_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  WITH mine AS (SELECT u.org_id AS id FROM public.users u WHERE u.person_id = p_person_id),
       accounts AS (
         SELECT a.id FROM public.organizations a
          WHERE a.kind = 'platform'
            AND a.id IN (SELECT c.parent_org_id FROM public.organizations c WHERE c.id IN (SELECT m.id FROM mine m))
            AND NOT EXISTS (SELECT 1 FROM public.users u JOIN public.organizations c ON c.id = u.org_id
                             WHERE (c.id = a.id OR c.parent_org_id = a.id)
                               AND u.person_id IS NOT NULL AND u.person_id <> p_person_id))
  SELECT r.id FROM (SELECT m.id FROM mine m UNION SELECT a.id FROM accounts a) AS r ORDER BY r.id
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION erasure_roots(uuid) FROM PUBLIC;
--> statement-breakpoint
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
