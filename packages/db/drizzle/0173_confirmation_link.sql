-- ADR-034 §3.2, steps 3 to 6: the two functions behind the client's link, keyed by the token's hash
-- alone. They have no org in the session, so the API role gains no cross-tenant read: a foreign, used,
-- expired or voided token, or a receipt that moved on after the request, is no row, all the same.
-- * What the click does is decided here, never by the caller: with an active client confirmation it
--   withdraws that one; with none it confirms the version the request named, VERIFIED and signed.
-- * The answers hold the ADR's allowlist and no id. What is shown is read from the signed bytes.

-- What the open link `p_token_hash` acts on, or no row.
CREATE FUNCTION confirmation_link(p_token_hash text)
RETURNS TABLE (request_id uuid, org_id uuid, kind text, receipt uuid, version integer, sha256 bytea,
               withdraws uuid)
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  q public.confirmation_requests%ROWTYPE;
  a public.receipt_confirmations%ROWTYPE;
  r record;
BEGIN
  SELECT * INTO q FROM public.confirmation_requests x
   WHERE x.token_hash = p_token_hash AND x.status = 'open' AND x.expires_at > pg_catalog.clock_timestamp();
  IF NOT FOUND OR EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = q.org_id) THEN
    RETURN;
  END IF;
  kind := CASE WHEN q.action_id IS NULL THEN 'verification' ELSE 'action' END;
  receipt := coalesce(q.action_id, q.verification_id);
  SELECT * INTO a FROM public.confirmation_active(q.org_id, receipt, 'client');
  IF a.id IS NOT NULL THEN
    version := a.receipt_version; sha256 := a.receipt_payload_sha256; withdraws := a.id;
  ELSE
    SELECT * INTO r FROM public.confirmation_receipt(q.org_id, kind, receipt);
    IF r.confirmable IS NOT TRUE THEN
      RETURN;
    END IF;
    version := r.version; sha256 := r.sha256;
  END IF;
  IF version IS DISTINCT FROM q.receipt_version THEN
    RETURN;
  END IF;
  request_id := q.id; org_id := q.org_id;
  RETURN NEXT;
END
$$;
--> statement-breakpoint
-- POST /public/confirmations/view: opening the link changes nothing, so a mail scanner does not either.
CREATE FUNCTION confirmation_view(p_token_hash text)
RETURNS TABLE (type text, checks jsonb, agency_name text, client_confirmed_version integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT p.core ->> 'type',
         -- three keys of each check, never the object as it is signed
         (SELECT coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('check', c.v -> 'check',
                   'result', c.v -> 'result', 'checked_at', c.v -> 'checked_at') ORDER BY c.n), '[]'::jsonb)
            FROM pg_catalog.jsonb_array_elements(
                   CASE WHEN l.kind = 'action' THEN p.core #> '{verification,checks}' ELSE p.core -> 'checks' END)
                 WITH ORDINALITY AS c(v, n)),
         public.confirmation_agency_name(l.org_id),
         CASE WHEN l.withdraws IS NOT NULL THEN l.version END
    FROM public.confirmation_link(p_token_hash) l
    CROSS JOIN LATERAL (
      SELECT pg_catalog.convert_from(b.payload, 'UTF8')::jsonb AS core
        FROM (SELECT s.payload FROM public.receipt_signatures s
               WHERE l.kind = 'action' AND s.action_id = l.receipt AND s.org_id = l.org_id
                 AND s.payload_sha256 = l.sha256
              UNION ALL
              SELECT s.payload FROM public.verification_signatures s
               WHERE l.kind = 'verification' AND s.verification_id = l.receipt AND s.org_id = l.org_id
                 AND s.payload_sha256 = l.sha256) b
       LIMIT 1) p
$$;
--> statement-breakpoint
-- POST /public/confirmations/confirm: the row, its event and the token's use commit together.
CREATE FUNCTION confirmation_confirm(p_token_hash text)
RETURNS TABLE (withdrawn boolean, confirmed_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  q public.confirmation_requests%ROWTYPE;
  l record;
  c public.receipt_confirmations%ROWTYPE;
BEGIN
  -- which receipt, read without a lock: the order is the advisory lock, the erasure gate, then rows
  SELECT * INTO q FROM public.confirmation_requests x WHERE x.token_hash = p_token_hash AND x.status = 'open';
  IF NOT FOUND THEN
    RETURN;
  END IF;
  PERFORM public.confirmation_enter(q.org_id, coalesce(q.action_id, q.verification_id));
  PERFORM 1 FROM public.confirmation_requests x WHERE x.id = q.id FOR UPDATE;
  SELECT * INTO l FROM public.confirmation_link(p_token_hash);
  IF NOT FOUND THEN
    RETURN;
  END IF;
  c := public.confirmation_write(l.org_id, l.kind, l.receipt, l.version, l.sha256, 'client', l.withdraws,
                                 NULL, l.request_id);
  RETURN QUERY SELECT c.withdraws IS NOT NULL, c.confirmed_at;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION confirmation_link(text), confirmation_view(text), confirmation_confirm(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION confirmation_view(text), confirmation_confirm(text) TO levyrail_app;
