-- verification_publication_of (ADR-032 §3.6a, issue #2503): the owner's view of a verification's
-- publication, for GET /v1/verifications/{id} (`public`, `public_id`). No table, one function.
-- * One row for a verification the session may read, the same scope as the verifications policy
--   (app_org_visible, 0151); no row for an unknown id or one the session may not read, so the route's
--   generic 404 stays the read's own.
-- * (true, public_id) exactly when public_verification(public_id) answers it (0185): the latest row
--   of the verification is public and verification_publishable holds now; else (false, NULL). So a
--   withdrawal, a revoked key, a lost eligibility or an erased org all read (false, NULL), as the
--   public read gives no row for them.
-- * verification_publishable reads across tenants and stays internal; this function only calls it
--   for a verification the session may already read, and returns nothing else of it.
CREATE FUNCTION verification_publication_of(p_verification uuid)
RETURNS TABLE (is_public boolean, public_id text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT coalesce(p.public AND public.verification_publishable(v.id), false),
         CASE WHEN coalesce(p.public AND public.verification_publishable(v.id), false)
              THEN p.public_id END
    FROM public.verifications v
    LEFT JOIN LATERAL (
      SELECT q.public, q.public_id FROM public.verification_publications q
       WHERE q.verification_id = v.id AND q.org_id = v.org_id
       ORDER BY q.seq DESC LIMIT 1) p ON true
   WHERE v.id = p_verification AND public.app_org_visible(v.org_id);
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION verification_publication_of(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION verification_publication_of(uuid) TO levyrail_app;
