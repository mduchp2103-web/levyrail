-- ADR-034 §3.2 (C-3): the agency confirms one version of a receipt at most ten times in 24 hours.
-- Confirming and withdrawing in a loop had no bound, and each row is signed and becomes a leaf of the
-- daily anchor, whose cap (anchor_cap) all orgs share. A withdrawal is never refused for it, so a
-- version has at most twenty agency rows a day. The client's side is bounded by its requests (0171).
-- The count is under the receipt's advisory lock (confirmation_enter), so callers at once cannot pass it.
-- The body is 0169's; only the branch of `rate_limited` is new. Owner and grants stay.
CREATE OR REPLACE FUNCTION confirm_receipt_as_agency(p_user uuid, p_kind text, p_receipt uuid, p_withdraws uuid)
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
  ELSIF (SELECT count(*) FROM public.receipt_confirmations x
          WHERE x.org_id = o AND (x.action_id = p_receipt OR x.verification_id = p_receipt)
            AND x.receipt_version = r.version AND x.party = 'agency' AND x.withdraws IS NULL
            AND x.confirmed_at > pg_catalog.clock_timestamp() - interval '24 hours') >= 10 THEN
    RETURN QUERY SELECT 'rate_limited'::text, NULL::uuid, NULL::integer, NULL::timestamptz;
    RETURN;
  ELSE
    c := public.confirmation_write(o, p_kind, p_receipt, r.version, r.sha256, 'agency', NULL, p_user, NULL);
  END IF;
  RETURN QUERY SELECT 'recorded'::text, c.id, c.receipt_version, c.confirmed_at;
END
$$;
