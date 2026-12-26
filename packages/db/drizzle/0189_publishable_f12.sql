-- Hand-written. receipt_publishable (0157), read again at every public read, gains one gate; the
-- rest of its body is unchanged and CREATE OR REPLACE keeps its owner and grants. A second gate
-- (F13-32) applies 0188's rule to execution events written before it.
-- ADR-006 §7.2 item 6 (amendment A1): false for an `http.request` whose approved snapshot
-- declares an http_check that is not eligible under §7.2 item 1. Private receipts, counts and
--    packs already issued are unchanged: they read the stored plan and the recorded verification.
-- http_check_eligible mirrors `httpCheckIneligible` (packages/actions-core, http-request.ts) on the
-- canonical hrefs `prepare` stores: the host name (the port is not compared), one trailing dot
-- off, and `expect` naming `body_contains` or `body_sha256`.
CREATE FUNCTION http_check_eligible(p_payload jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$
  -- A host is a lower-case name or a bracketed IPv6 address, then an optional port of at most
  -- 65535, then the path, query, fragment or the end. Anything else is not eligible (fail closed).
  SELECT coalesce((
    SELECT regexp_replace(o[1], '[.]$', '') = regexp_replace(c[1], '[.]$', '')
           AND (o[2] IS NULL OR o[2]::integer <= 65535)
           AND (c[2] IS NULL OR c[2]::integer <= 65535)
           AND jsonb_typeof(p_payload->'verification'->'expect') = 'object'
           AND (p_payload->'verification'->'expect' ? 'body_contains'
                OR p_payload->'verification'->'expect' ? 'body_sha256')
      FROM (SELECT regexp_match(p_payload->>'url', h) AS o,
                   regexp_match(p_payload->'verification'->>'url', h) AS c
              FROM (SELECT '^https://([a-z0-9.-]+|\[[0-9a-f:.]+\])(?::([0-9]{1,5}))?(?:[/?#]|$)'
                           AS h) r) m),
    false)
$$;
--> statement-breakpoint
-- Internal: called only from receipt_publishable (SECURITY DEFINER) below.
REVOKE ALL ON FUNCTION http_check_eligible(jsonb) FROM PUBLIC;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION receipt_publishable(p_action uuid) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  a record;
  ev record;
  ids uuid[];
  n integer;
  passed integer;
  open_class integer;
  other_class integer;
  readback boolean;
  page boolean;
  connector integer;
  site text;
BEGIN
  SELECT x.id, x.org_id, x.target_kind, x.type, x.execution_mode,
         split_part(x.type, '.', 1) AS provider INTO a
    FROM public.actions x
    WHERE x.id = p_action
      AND x.execution_status = 'SUCCEEDED' AND x.verification_status = 'VERIFIED'
      AND x.evidence_level = 'verified' AND x.sandbox IS FALSE
      AND NOT EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = x.org_id);
  IF NOT FOUND THEN RETURN false; END IF;
  -- 0189, ADR-006 §7.2 item 6: an `http.request` whose approved snapshot declares an http_check
  -- that is not eligible (item 1) is not public, whatever was recorded before the rule.
  IF a.type = 'http.request' AND EXISTS (
       SELECT 1 FROM public.action_snapshots s
        WHERE s.action_id = a.id AND s.org_id = a.org_id
          AND s.content->'payload'->'verification'->>'check' = 'http_check'
          AND NOT public.http_check_eligible(s.content->'payload')) THEN
    RETURN false;
  END IF;
  -- F13-32, ADR-006 §7.2 item 3: a delegated `http.request` made SUCCEEDED by reconcile counts only
  -- after a live `unknown` report, the rule 0188 enforces for new events; this covers rows written
  -- before it.
  IF a.type = 'http.request' AND a.execution_mode = 'delegated'
     AND (SELECT e.source FROM public.action_events e
           WHERE e.action_id = a.id AND e.org_id = a.org_id AND e.axis = 'execution'
           ORDER BY e.seq DESC LIMIT 1) IS NOT DISTINCT FROM 'reconcile'
     AND NOT EXISTS (SELECT 1 FROM public.execution_reports r
                       WHERE r.org_id = a.org_id AND r.action_id = a.id
                         AND r.late IS FALSE AND r.outcome = 'unknown') THEN
    RETURN false;
  END IF;
  -- The host of a per-host provider, as the read used it: the store, the guild or the site of the
  -- action's own snapshot (Teams binds the team instead, below). Only for deriving an older row.
  IF a.provider IN ('woocommerce', 'discord', 'search_console', 'teams') THEN
    SELECT CASE a.provider
             WHEN 'woocommerce' THEN s.content->'payload'->>'store'
             WHEN 'discord' THEN s.content->'payload'->>'guild_id'
             WHEN 'search_console' THEN s.content->'payload'->>'site_url'
             WHEN 'teams' THEN s.content->'payload'->>'team_id'
           END INTO site
      FROM public.action_snapshots s
      WHERE s.action_id = a.id AND s.org_id = a.org_id;
  END IF;
  SELECT e.to_status, e.data INTO ev
    FROM public.action_events e
    WHERE e.action_id = a.id AND e.org_id = a.org_id AND e.axis = 'verification'
    ORDER BY e.seq DESC LIMIT 1;
  IF NOT FOUND OR ev.to_status IS DISTINCT FROM 'VERIFIED'
     OR jsonb_typeof(ev.data->'results') IS DISTINCT FROM 'array' THEN
    RETURN false;
  END IF;
  -- The event trigger (0034) only lets uuids in; a value that is not one is "no", never an error
  -- on the public read.
  IF EXISTS (SELECT 1 FROM jsonb_array_elements_text(ev.data->'results') v
             WHERE v !~ '^[0-9a-fA-F]{8}-([0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$') THEN
    RETURN false;
  END IF;
  SELECT coalesce(array_agg(DISTINCT v::uuid), '{}') INTO ids
    FROM jsonb_array_elements_text(ev.data->'results') v;
  SELECT count(*), count(*) FILTER (WHERE r.result = 'pass'),
         count(*) FILTER (WHERE r.address_class = 'public'),
         count(*) FILTER (WHERE r.address_class IS NOT NULL AND r.address_class <> 'public'),
         coalesce(bool_or(r.check = 'rest_readback' AND r.result = 'pass'), false),
         coalesce(bool_or(r.check = 'public_url' AND r.result = 'pass'), false)
    INTO n, passed, open_class, other_class, readback, page
    FROM public.verification_results r
    WHERE r.id = ANY (ids) AND r.action_id = a.id AND r.org_id = a.org_id;
  -- ADR-037 §2 (b): passed connector reads whose reading account is of the action's org and of the
  -- type's provider, and was live at the read: made at or before it, not revoked before it. A later
  -- revoke does not undo a read made while the account was live. A row written before the reading
  -- account was recorded (0156) counts only when exactly one such account was live at its read;
  -- for a per-host provider, of the action's host (a Teams team bound to it at the read), so two
  -- live stores of one org each keep their own receipts.
  SELECT count(*) INTO connector
    FROM public.verification_results r
    WHERE r.id = ANY (ids) AND r.action_id = a.id AND r.org_id = a.org_id
      AND r."check" = 'connector_read' AND r.result = 'pass'
      AND CASE
        WHEN r.connector_account_id IS NOT NULL THEN EXISTS (
          SELECT 1 FROM public.connector_accounts c
           WHERE c.id = r.connector_account_id AND c.org_id = a.org_id
             AND c.provider = a.provider
             AND c.created_at <= r.checked_at
             AND (c.revoked_at IS NULL OR c.revoked_at > r.checked_at)
             -- A per-host provider: the named account is the one of the action's host, too.
             AND CASE
               WHEN a.provider IN ('woocommerce', 'discord', 'search_console') THEN c.host = site
               WHEN a.provider = 'teams' THEN EXISTS (
                 SELECT 1 FROM public.connector_account_objects o
                  WHERE o.account_id = c.id AND o.org_id = a.org_id
                    AND o.provider = 'teams' AND o.host = c.host AND o.object_id = site
                    AND o.created_at <= r.checked_at
                    AND (o.released_at IS NULL OR o.released_at > r.checked_at))
               ELSE true
             END)
        -- A row with no account: derived only for a read of the type's own provider (the judge
        -- writes it into the evidence); a read with no account at all (a public API) never counts.
        ELSE r.evidence->>'provider' = a.provider AND (SELECT count(*) FROM public.connector_accounts c
               WHERE c.org_id = a.org_id AND c.provider = a.provider
                 AND c.created_at <= r.checked_at
                 AND (c.revoked_at IS NULL OR c.revoked_at > r.checked_at)
                 AND CASE
                   WHEN a.provider IN ('woocommerce', 'discord', 'search_console') THEN
                     c.host = site
                   WHEN a.provider = 'teams' THEN EXISTS (
                     SELECT 1 FROM public.connector_account_objects o
                      WHERE o.account_id = c.id AND o.org_id = a.org_id
                        AND o.provider = 'teams' AND o.host = c.host AND o.object_id = site
                        AND o.created_at <= r.checked_at
                        AND (o.released_at IS NULL OR o.released_at > r.checked_at))
                   ELSE true
                 END) = 1
      END;
  RETURN coalesce(n > 0 AND n = cardinality(ids) AND passed = n
    AND (open_class >= 1 OR connector >= 1) AND other_class = 0
    AND (a.target_kind <> 'cms_post' OR (readback AND page)), false);
END
$$;
