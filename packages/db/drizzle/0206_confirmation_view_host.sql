-- Hand-written. R10-F5, ADR-034 §3.2 (`target_host`): the client's link page names the site a post
-- was published on. `confirmation_view` (0173) gets one more column, last: for an action whose signed
-- type is `cms.publish_post`, `target.host` of the same signed bytes the other columns are read from,
-- never the site's settings: a confirmed version still names the site it was signed with after that
-- site moved (an unconfirmed receipt whose site moved has no working link, as before). NULL for every
-- other type, for a verification, and when those bytes name no host or one that is not a public host
-- as the payload builder writes it (`receipt_public_host`, 0116): never an error. Otherwise the
-- function is 0173's, unchanged.
-- * A new result column needs DROP and CREATE; owner, search path and grants are those of 0173. Nothing
--   in the database calls the function, and no row is read or written here.
-- * Deploy: the old app reads the columns by name and ignores the new one, so it works against this
--   function. The new app reads an absent column as NULL, so it works against 0173's, and the app can be
--   rolled back or run ahead of this migration. The function changes in one transaction; opening a link
--   writes nothing, so a view that fails at that moment can be opened again.
DROP FUNCTION confirmation_view(text);
--> statement-breakpoint
CREATE FUNCTION confirmation_view(p_token_hash text)
RETURNS TABLE (type text, checks jsonb, agency_name text, client_confirmed_version integer,
               target_host text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT p.core ->> 'type',
         -- three keys of each check, never the object as it is signed
         (SELECT coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('check', c.v -> 'check',
                   'result', c.v -> 'result', 'checked_at', c.v -> 'checked_at') ORDER BY c.n), '[]'::jsonb)
            FROM pg_catalog.jsonb_array_elements(
                   CASE WHEN l.kind = 'action' THEN p.core #> '{verification,checks}' ELSE p.core -> 'checks' END)
                 WITH ORDINALITY AS c(v, n)),
         public.confirmation_agency_name(l.org_id),
         CASE WHEN l.withdraws IS NOT NULL THEN l.version END,
         -- 0206: the host as signed, only when it is exactly a public host; a string and nothing else
         CASE WHEN l.kind = 'action' AND p.core ->> 'type' = 'cms.publish_post'
               AND pg_catalog.jsonb_typeof(p.core #> '{target,host}') = 'string'
               AND public.receipt_public_host(p.core #>> '{target,host}') = p.core #>> '{target,host}'
              THEN p.core #>> '{target,host}' END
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
REVOKE ALL ON FUNCTION confirmation_view(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION confirmation_view(text) TO levyrail_app;
