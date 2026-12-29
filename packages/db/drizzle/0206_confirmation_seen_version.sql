-- ADR-034 §3.2, the proposed amendment F4-8 (held until it is accepted): the agency's confirmation can
-- name the version of the receipt the person saw. If the receipt has another version now, nothing is
-- written and the answer is `receipt_version_changed` with the current one. Without it, as before.
-- 0195's body; the new argument, the new branch and the last column of the answer are what is new. The
-- argument has no default: a call of the present four-argument form would then match both.
CREATE FUNCTION confirm_receipt_as_agency(p_user uuid, p_kind text, p_receipt uuid, p_withdraws uuid,
                                          p_version integer)
RETURNS TABLE (outcome text, confirmation_id uuid, receipt_version integer, confirmed_at timestamptz,
               current_receipt_version integer)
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
    RETURN QUERY SELECT who, NULL::uuid, NULL::integer, NULL::timestamptz, NULL::integer;
    RETURN;
  END IF;
  IF p_version IS NOT NULL AND (p_version < 1 OR p_withdraws IS NOT NULL) THEN
    RAISE EXCEPTION 'a version is 1 or more, and never of a withdrawal' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO r FROM public.confirmation_receipt(o, p_kind, p_receipt);
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'not_found'::text, NULL::uuid, NULL::integer, NULL::timestamptz, NULL::integer;
    RETURN;
  END IF;
  SELECT * INTO a FROM public.confirmation_active(o, p_receipt, 'agency');
  IF p_withdraws IS NOT NULL THEN
    -- the active one only; whatever the receipt says now (§3.2)
    IF a.id IS DISTINCT FROM p_withdraws OR a.receipt_payload_sha256 IS NULL THEN
      RETURN QUERY SELECT 'not_withdrawable'::text, NULL::uuid, NULL::integer, NULL::timestamptz, NULL::integer;
      RETURN;
    END IF;
    c := public.confirmation_write(o, p_kind, p_receipt, a.receipt_version, a.receipt_payload_sha256,
                                   'agency', a.id, p_user, NULL);
  ELSIF r.confirmable IS NOT TRUE THEN
    RETURN QUERY SELECT 'not_confirmable'::text, NULL::uuid, NULL::integer, NULL::timestamptz, NULL::integer;
    RETURN;
  ELSIF a.id IS NOT NULL THEN
    RETURN QUERY SELECT 'already_confirmed'::text, NULL::uuid, NULL::integer, NULL::timestamptz, NULL::integer;
    RETURN;
  ELSIF p_version IS NOT NULL AND p_version IS DISTINCT FROM r.version THEN
    -- `r` is the read the row would be written from, so no later version can come between
    RETURN QUERY SELECT 'receipt_version_changed'::text, NULL::uuid, NULL::integer, NULL::timestamptz, r.version;
    RETURN;
  ELSIF (SELECT count(*) FROM public.receipt_confirmations x
          WHERE x.org_id = o AND (x.action_id = p_receipt OR x.verification_id = p_receipt)
            AND x.receipt_version = r.version AND x.party = 'agency' AND x.withdraws IS NULL
            AND x.confirmed_at > pg_catalog.clock_timestamp() - interval '24 hours') >= 10
        OR (SELECT count(*) FROM (
              SELECT 1 FROM public.receipt_confirmations x
               WHERE x.org_id = o AND x.party = 'agency' AND x.withdraws IS NULL
                 AND x.confirmed_at > pg_catalog.clock_timestamp() - interval '24 hours'
               LIMIT 1000) recent) >= 1000 THEN
    RETURN QUERY SELECT 'rate_limited'::text, NULL::uuid, NULL::integer, NULL::timestamptz, NULL::integer;
    RETURN;
  ELSE
    c := public.confirmation_write(o, p_kind, p_receipt, r.version, r.sha256, 'agency', NULL, p_user, NULL);
  END IF;
  RETURN QUERY SELECT 'recorded'::text, c.id, c.receipt_version, c.confirmed_at, NULL::integer;
END
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION confirm_receipt_as_agency(uuid, text, uuid, uuid, integer) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION confirm_receipt_as_agency(uuid, text, uuid, uuid, integer) TO levyrail_app;--> statement-breakpoint
-- The present form, for an API that still calls it, is the new one without a version: one body, not two.
-- A later migration drops it. Owner and grants stay.
CREATE OR REPLACE FUNCTION confirm_receipt_as_agency(p_user uuid, p_kind text, p_receipt uuid, p_withdraws uuid)
RETURNS TABLE (outcome text, confirmation_id uuid, receipt_version integer, confirmed_at timestamptz)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT x.outcome, x.confirmation_id, x.receipt_version, x.confirmed_at
    FROM public.confirm_receipt_as_agency(p_user, p_kind, p_receipt, p_withdraws, NULL::integer) x
$$;
