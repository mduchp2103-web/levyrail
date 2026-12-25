-- ADR-034 §3.2, §3.3 (plan §7 step 3, part 2): an agency person confirms a receipt of the client
-- org of the session, and withdraws an agency confirmation. The row and its event commit together
-- (rule 3). Every refusal is a fixed word, in the ADR's order, and writes nothing.
--
-- The start of every function that writes confirmations of a receipt, before any row lock: the receipt's
-- advisory lock, then the erasure gate (the order of the ledger's migration).
CREATE FUNCTION confirmation_enter(p_org uuid, p_receipt uuid) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF p_org IS NULL THEN
    RAISE EXCEPTION 'confirmations: no organization in this session' USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM public.confirmation_lock(p_receipt);
  PERFORM public.erasure_pass(p_org);
END
$$;
--> statement-breakpoint
-- Who is an agency person, in one place: the holder of the account (the client org's parent, ADR-017
-- §2.5), or a person with a row of their own in the account org. Nobody has such a row today: sign-in
-- and add_client_org make people only in client orgs. Decided at each call. A function that
-- writes first holds the rows it rests on (confirmation_agency_hold), so a change of role or holder waits
-- for the write or the write for it (ADR-017 §2.6).
-- 'ok', or:
--   insufficient_role   not a signed-in person of exactly this org with at least p_role
--   not_agency_member   neither of the two
CREATE FUNCTION confirmation_agency_person(p_org uuid, p_user uuid, p_role text) RETURNS text
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  u public.users%ROWTYPE;
  roles CONSTANT text[] := ARRAY['viewer', 'approver', 'admin', 'owner'];
BEGIN
  IF p_org IS NULL OR p_role IS NULL OR p_role NOT IN ('approver', 'admin') THEN
    RAISE EXCEPTION 'confirmation_agency_person: an org and a role of approver or admin'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT * INTO u FROM public.users x WHERE x.id = p_user AND x.org_id = p_org;
  IF NOT FOUND OR u.person_id IS NULL
     OR (pg_catalog.array_position(roles, u.role) >= pg_catalog.array_position(roles, p_role)) IS NOT TRUE
     OR EXISTS (SELECT 1 FROM public.people p WHERE p.id = u.person_id AND p.deleted_at IS NOT NULL) THEN
    RETURN 'insufficient_role';
  END IF;
  IF EXISTS (SELECT 1 FROM public.organizations o
              JOIN public.organizations a ON a.id = o.parent_org_id AND a.holder_person_id = u.person_id
             WHERE o.id = p_org AND o.kind = 'seller')
     OR EXISTS (SELECT 1 FROM public.organizations o
                  JOIN public.users a ON a.org_id = o.parent_org_id AND a.person_id = u.person_id
                 WHERE o.id = p_org AND o.kind = 'seller') THEN
    RETURN 'ok';
  END IF;
  RETURN 'not_agency_member';
END
$$;
--> statement-breakpoint
-- A function that writes calls this after the gate and before the decision: the rows the decision reads
-- stay as they are until its commit, so a person who is being removed is either in or out. A read
-- decides without it.
CREATE FUNCTION confirmation_agency_hold(p_org uuid, p_user uuid) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  who uuid;
BEGIN
  SELECT x.person_id INTO who FROM public.users x WHERE x.id = p_user AND x.org_id = p_org FOR SHARE;
  PERFORM 1 FROM public.organizations o
    JOIN public.organizations a ON a.id = o.parent_org_id AND a.holder_person_id = who
   WHERE o.id = p_org FOR SHARE OF a;
  PERFORM 1 FROM public.organizations o
    JOIN public.users a ON a.org_id = o.parent_org_id AND a.person_id = who
   WHERE o.id = p_org FOR SHARE OF a;
END
$$;
--> statement-breakpoint
-- The receipt of p_org as it is now. No row: no such receipt in this org. `version` and `sha256` are
-- the latest signed version's, null when none is signed. `confirmable`: VERIFIED, and that signed
-- version is what the receipt says now (a newer content not signed yet is not confirmable); never
-- for an erased org. Call it under confirmation_lock.
CREATE FUNCTION confirmation_receipt(p_org uuid, p_kind text, p_receipt uuid)
RETURNS TABLE (version integer, sha256 bytea, confirmable boolean)
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  live boolean := NOT EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = p_org);
BEGIN
  IF p_kind = 'action' THEN
    RETURN QUERY
      SELECT s.receipt_version, s.payload_sha256,
             live AND a.verification_status = 'VERIFIED' AND s.payload IS NOT NULL
               AND pg_catalog.convert_from(s.payload, 'UTF8')::jsonb - 'iss' - 'receipt_version'
                   = public.receipt_payload_core(a.id)
        FROM public.actions a
        LEFT JOIN LATERAL (SELECT x.receipt_version, x.payload_sha256, x.payload
                             FROM public.receipt_signatures x
                            WHERE x.action_id = a.id AND x.org_id = a.org_id
                            ORDER BY x.receipt_version DESC, x.signed_at LIMIT 1) s ON true
       WHERE a.id = p_receipt AND a.org_id = p_org;
  ELSIF p_kind = 'verification' THEN
    RETURN QUERY
      SELECT CASE WHEN s.payload_sha256 IS NULL THEN NULL ELSE 1 END, s.payload_sha256,
             live AND coalesce(v.verdict = 'VERIFIED', false) AND s.payload_sha256 IS NOT NULL
        FROM public.verifications v
        LEFT JOIN LATERAL (SELECT x.payload_sha256 FROM public.verification_signatures x
                            WHERE x.verification_id = v.id AND x.org_id = v.org_id
                            ORDER BY x.signed_at LIMIT 1) s ON true
       WHERE v.id = p_receipt AND v.org_id = p_org;
  ELSE
    RAISE EXCEPTION 'confirmation_receipt: action or verification' USING ERRCODE = 'check_violation';
  END IF;
END
$$;
--> statement-breakpoint
-- The active confirmation of one party on a receipt, in any version; no row when there is none.
CREATE FUNCTION confirmation_active(p_org uuid, p_receipt uuid, p_party text)
RETURNS SETOF receipt_confirmations
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT c.* FROM public.receipt_confirmations c
   WHERE c.org_id = p_org AND c.party = p_party AND c.withdraws IS NULL
     AND (c.action_id = p_receipt OR c.verification_id = p_receipt)
     AND NOT EXISTS (SELECT 1 FROM public.receipt_confirmations w WHERE w.withdraws = c.id)
$$;
--> statement-breakpoint
-- The one writer of the ledger: the row and its event.
CREATE FUNCTION confirmation_write(p_org uuid, p_kind text, p_receipt uuid, p_version integer,
  p_sha256 bytea, p_party text, p_withdraws uuid, p_user uuid, p_request uuid)
RETURNS receipt_confirmations
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  c public.receipt_confirmations%ROWTYPE;
BEGIN
  INSERT INTO public.receipt_confirmations (id, org_id, action_id, verification_id, receipt_version,
      receipt_payload_sha256, party, withdraws, user_id, request_id, confirmed_at)
    VALUES (pg_catalog.gen_random_uuid(), p_org, CASE WHEN p_kind = 'action' THEN p_receipt END,
            CASE WHEN p_kind = 'verification' THEN p_receipt END, p_version, p_sha256, p_party,
            p_withdraws, p_user, p_request, pg_catalog.clock_timestamp())
    RETURNING * INTO c;
  INSERT INTO public.confirmation_events (id, org_id, type, confirmation_id, request_id, actor_user_id, occurred_at)
    VALUES (pg_catalog.gen_random_uuid(), p_org,
            CASE WHEN p_withdraws IS NULL THEN 'confirmation.confirmed' ELSE 'confirmation.withdrawn' END,
            c.id, p_request, p_user, pg_catalog.clock_timestamp());
  RETURN c;
END
$$;
--> statement-breakpoint
-- POST …/confirmations. p_withdraws null: confirm the current version; else withdraw that one.
-- `outcome`: recorded (with the row), insufficient_role, not_agency_member, not_found,
-- not_confirmable, already_confirmed, not_withdrawable.
CREATE FUNCTION confirm_receipt_as_agency(p_user uuid, p_kind text, p_receipt uuid, p_withdraws uuid)
RETURNS TABLE (outcome text, confirmation_id uuid, receipt_version integer, confirmed_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  o uuid := public.app_current_org_id();
  who text;
  r record;
  a public.receipt_confirmations%ROWTYPE;
  c public.receipt_confirmations%ROWTYPE;
BEGIN
  PERFORM public.confirmation_enter(o, p_receipt);
  PERFORM public.confirmation_agency_hold(o, p_user);
  who := public.confirmation_agency_person(o, p_user, 'approver');
  IF who <> 'ok' THEN
    RETURN QUERY SELECT who, NULL::uuid, NULL::integer, NULL::timestamptz;
    RETURN;
  END IF;
  SELECT * INTO r FROM public.confirmation_receipt(o, p_kind, p_receipt);
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'not_found'::text, NULL::uuid, NULL::integer, NULL::timestamptz;
    RETURN;
  END IF;
  SELECT * INTO a FROM public.confirmation_active(o, p_receipt, 'agency');
  IF p_withdraws IS NOT NULL THEN
    -- the active one only; whatever the receipt says now (§3.2)
    IF a.id IS DISTINCT FROM p_withdraws OR a.receipt_payload_sha256 IS NULL THEN
      RETURN QUERY SELECT 'not_withdrawable'::text, NULL::uuid, NULL::integer, NULL::timestamptz;
      RETURN;
    END IF;
    c := public.confirmation_write(o, p_kind, p_receipt, a.receipt_version, a.receipt_payload_sha256,
                                   'agency', a.id, p_user, NULL);
  ELSIF r.confirmable IS NOT TRUE THEN
    RETURN QUERY SELECT 'not_confirmable'::text, NULL::uuid, NULL::integer, NULL::timestamptz;
    RETURN;
  ELSIF a.id IS NOT NULL THEN
    RETURN QUERY SELECT 'already_confirmed'::text, NULL::uuid, NULL::integer, NULL::timestamptz;
    RETURN;
  ELSE
    c := public.confirmation_write(o, p_kind, p_receipt, r.version, r.sha256, 'agency', NULL, p_user, NULL);
  END IF;
  RETURN QUERY SELECT 'recorded'::text, c.id, c.receipt_version, c.confirmed_at;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION confirmation_enter(uuid, uuid), confirmation_agency_hold(uuid, uuid),
  confirmation_agency_person(uuid, uuid, text),
  confirmation_receipt(uuid, text, uuid), confirmation_active(uuid, uuid, text),
  confirmation_write(uuid, text, uuid, integer, bytea, text, uuid, uuid, uuid),
  confirm_receipt_as_agency(uuid, text, uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION confirm_receipt_as_agency(uuid, text, uuid, uuid) TO levyrail_app;
