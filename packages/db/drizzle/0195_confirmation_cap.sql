-- ADR-034 §3.2 (C-3): in any 24 hours the agency confirms one version of a receipt at most ten times,
-- and a client org's receipts together at most 1,000 times. Confirming and withdrawing in a loop had no
-- bound, and each row is signed and becomes a leaf of the daily anchor, whose cap (anchor_cap) all orgs
-- share. A withdrawal is never refused for it; there is at most one for each confirmation.
-- The first count is under the receipt's advisory lock (confirmation_enter), so callers at once cannot
-- pass it. The second is not locked per org: callers at once on other receipts can pass it by their
-- number, which does not matter for what it is for. The client's side is bounded by its requests (0171).
DROP INDEX "receipt_confirmations_org_idx";--> statement-breakpoint
CREATE INDEX "receipt_confirmations_org_time_idx" ON "receipt_confirmations" USING btree ("org_id","confirmed_at");
--> statement-breakpoint
-- 0169's body; only the branch of `rate_limited` is new. Owner and grants stay. `outcome`: recorded
-- (with the row), insufficient_role, not_agency_member, not_found, not_confirmable, already_confirmed,
-- rate_limited, not_withdrawable.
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
            AND x.confirmed_at > pg_catalog.clock_timestamp() - interval '24 hours') >= 10
        OR (SELECT count(*) FROM (
              SELECT 1 FROM public.receipt_confirmations x
               WHERE x.org_id = o AND x.party = 'agency' AND x.withdraws IS NULL
                 AND x.confirmed_at > pg_catalog.clock_timestamp() - interval '24 hours'
               LIMIT 1000) recent) >= 1000 THEN
    RETURN QUERY SELECT 'rate_limited'::text, NULL::uuid, NULL::integer, NULL::timestamptz;
    RETURN;
  ELSE
    c := public.confirmation_write(o, p_kind, p_receipt, r.version, r.sha256, 'agency', NULL, p_user, NULL);
  END IF;
  RETURN QUERY SELECT 'recorded'::text, c.id, c.receipt_version, c.confirmed_at;
END
$$;
