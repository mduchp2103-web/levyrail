-- Hand-written. F16-3 (ADR-032 §3.6a): a locked org's verifications are not public. The twin of
-- 0192 for receipts. `verification_publishable` is checked at publication and at every public read,
-- so while the operator's lock stands (ADR-005 §2.4, `org_locked`, 0042) `/rv/<id>` answers as not
-- found; on unlock it comes back under the same `public_id`, with no row written. Withdrawing asks
-- nothing of it and still works. Otherwise the function is 0198's, unchanged.
CREATE OR REPLACE FUNCTION verification_publishable(p_verification uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT coalesce((
    SELECT v.state = 'done' AND v.verdict = 'VERIFIED' AND v.rechecks_of IS NULL
       AND (v.type <> 'web.page_contains' OR public.public_check_stands(v.public_check_url, v.created_at))
       AND NOT EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = v.org_id)
       -- new: not while the org is locked by the operator.
       AND NOT public.org_locked(v.org_id)
       AND EXISTS (SELECT 1 FROM public.verification_signatures s
                     JOIN public.receipt_signing_keys k ON k.kid = s.kid
                    WHERE s.verification_id = v.id AND s.org_id = v.org_id AND k.revoked_at IS NULL)
      FROM public.verifications v WHERE v.id = p_verification), false);
$$;
