-- verification_publication_of (ADR-032 §3.6a, issue #2503): the owner's view of a verification's
-- publication, for GET /v1/verifications/{id} (`public`, `public_id`). No table, one function.
-- * One row for a verification of exactly the session's org (app_current_org_id(), as the owner's
--   read verificationOf and the writer set_verification_publication scope it; an agency's client
--   is not its own); no row for an unknown id or another org's. It does not know the credential's
--   agent: the route calls it only for a verification its own read already returned.
-- * (true, public_id) exactly when public_verification(public_id) answers it (0185): the latest row
--   of the verification is public and verification_publishable holds now; else (false, NULL). So a
--   withdrawal, a revoked key, a lost eligibility or an erased org all read (false, NULL), as the
--   public read gives no row for them.
-- * verification_publishable reads across tenants and stays internal; this function only calls it
--   for a verification of the session's org, and returns nothing else of it.
CREATE FUNCTION verification_publication_of(p_verification uuid)
RETURNS TABLE (is_public boolean, public_id text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT s.shown, CASE WHEN s.shown THEN p.public_id END
    FROM public.verifications v
    LEFT JOIN LATERAL (
      SELECT q.public, q.public_id FROM public.verification_publications q
       WHERE q.verification_id = v.id AND q.org_id = v.org_id
       ORDER BY q.seq DESC LIMIT 1) p ON true
    CROSS JOIN LATERAL (
      SELECT coalesce(p.public AND public.verification_publishable(v.id), false) AS shown) s
   WHERE v.id = p_verification AND v.org_id = public.app_current_org_id();
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION verification_publication_of(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION verification_publication_of(uuid) TO levyrail_app;
