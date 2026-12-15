ALTER TABLE "receipt_signing_keys" DROP CONSTRAINT "receipt_signing_keys_issuer";--> statement-breakpoint
ALTER TABLE "receipt_signing_keys" ADD CONSTRAINT "receipt_signing_keys_issuer" CHECK (length("receipt_signing_keys"."issuer") <= 267 AND ("receipt_signing_keys"."issuer" ~ '^https://[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*(:[0-9]{1,5})?$' OR "receipt_signing_keys"."issuer" ~ '^http://(localhost|127\.0\.0\.1)(:[0-9]{1,5})?$'));--> statement-breakpoint
-- The issuer CHECK of 0114 now matches the contract's ReceiptIssuer: DNS labels of at most 63
-- characters and 267 in all (C4 7733163522); no key exists in any deployment that it would refuse.
-- ADR-018a PR 2b-i (§2.5, §2.6; ADR-018 §2): the builder of the signed payload. The worker
-- claims a receipt job, reads the payload's fields from receipt_sign_input, adds iss and
-- receipt_version, signs, and hands the bytes to the writer (PR 2b-ii). One builder,
-- receipt_payload_core, serves both, so the bytes signed and the bytes checked come from one place.
--
-- receipt_public_host: the public-host rule of the public receipt (spec §6.6; contract PublicHost in
-- packages/contracts/src/api/auth.ts, with apps/api hostWithoutPort), ported to SQL. Its definition
-- is the shared vectors file tests/contract/fixtures/signed-receipts/public-host.json (#1394, merged
-- in #1425): the contract, SDK and DB tests all read that file. NULL means "not public": the
-- payload then has no target host. Every reader takes target.host from the signed payload this
-- builder made, never recomputed from base_url (ADR-018a §2.5).
CREATE FUNCTION receipt_public_host(p_host text) RETURNS text
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  h text := regexp_replace(p_host, ':[0-9]{1,5}$', '');
  o int[];
  last text;
BEGIN
  IF h IS NULL OR length(h) > 253
     OR h !~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$' THEN
    RETURN NULL;
  END IF;
  IF h ~ '^[0-9.]+$' THEN
    IF h !~ '^(0|[1-9][0-9]{0,2})(\.(0|[1-9][0-9]{0,2})){3}$' THEN RETURN NULL; END IF;
    o := string_to_array(h, '.')::int[];
    IF o[1] > 255 OR o[2] > 255 OR o[3] > 255 OR o[4] > 255
       OR o[1] = 0 OR o[1] = 10 OR o[1] = 127 OR o[1] >= 224
       OR (o[1] = 100 AND o[2] BETWEEN 64 AND 127)
       OR (o[1] = 169 AND o[2] = 254)
       OR (o[1] = 172 AND o[2] BETWEEN 16 AND 31)
       OR (o[1] = 192 AND o[2] = 0 AND o[3] IN (0, 2))
       OR (o[1] = 192 AND o[2] = 168)
       OR (o[1] = 198 AND o[2] IN (18, 19))
       OR (o[1] = 198 AND o[2] = 51 AND o[3] = 100)
       OR (o[1] = 203 AND o[2] = 0 AND o[3] = 113) THEN
      RETURN NULL;
    END IF;
    RETURN h;
  END IF;
  last := substring(h FROM '[^.]*$');
  IF last ~ '^(0x[0-9a-f]*|[0-9]+)$'
     OR last IN ('localhost','local','internal','localdomain','lan','home','corp','intranet','test','invalid','example') THEN
    RETURN NULL;
  END IF;
  RETURN h;
END
$$;

--> statement-breakpoint
-- The public host of an https URL: the host part, ASCII lower-cased (as a WHATWG URL would),
-- through receipt_public_host. A URL with user info, another scheme, or a host that is not public
-- (an IDN not already in its A-label form included) has none.
-- A port above 65535 (which a WHATWG URL refuses) gives no host either.
CREATE FUNCTION receipt_link_host(p_url text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT CASE WHEN coalesce(substring(hp FROM ':([0-9]{1,5})$')::int, 0) > 65535 THEN NULL
              ELSE public.receipt_public_host(
                translate(hp, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz')) END
    FROM (SELECT substring(p_url FROM '^[Hh][Tt][Tt][Pp][Ss]://([^/?#@]+)(?:[/?#]|$)') AS hp) u
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION receipt_public_host(text) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION receipt_link_host(text) FROM PUBLIC;
--> statement-breakpoint
-- A time as the payload carries it (ADR-018 §2): UTC, exactly three fractional digits, Z.
-- to_char's MS truncates (14:00:00.9995 → .999), never rounds, as the ADR requires. A time with
-- no such form (NULL, ±infinity, a year outside 1–9999 in UTC) is refused: nothing is signed
-- that no verifier would accept.
CREATE FUNCTION receipt_time(p_t timestamptz) RETURNS text
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF p_t IS NULL OR NOT isfinite(p_t)
     OR extract(year FROM p_t AT TIME ZONE 'UTC') NOT BETWEEN 1 AND 9999 THEN
    RAISE EXCEPTION 'receipt_time: % has no payload form', coalesce(p_t::text, 'NULL')
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN to_char(p_t AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
END
$$;
--> statement-breakpoint
-- The allowlisted fields of the signed payload (ADR-018 §2), without iss and receipt_version,
-- which the worker adds. Built by copying named values, never by deleting from a receipt.
-- No grant: called only by receipt_sign_input and by the writer (PR 2b-ii), which check the org,
-- the claim and erasure first. NULL for an unknown action.
--   checks: the verification rows the action's latest verification event cites (0106), ordered
--   byte-wise by (checked_at, check, result) on the formatted strings; equal entries are kept.
--   target: { host } = the public host of the action's site base_url (cms_sites is append-only
--   and an action's site is fixed at create, so the host is the same in every version; C4
--   7733163522). Absent, never null or {}, when the action has no site (generic) or the host is
--   not public.
CREATE FUNCTION receipt_payload_core(p_action uuid) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT jsonb_build_object(
    'schema', 'levyrail.signed_receipt.v1',
    'action_id', a.id::text,
    'type', a.type,
    'snapshot', jsonb_build_object('hash', a.snapshot_hash),
    'execution', jsonb_build_object(
      'status', a.execution_status,
      'closed_at', CASE WHEN a.execution_status = 'UNKNOWN' THEN NULL
                        ELSE public.receipt_time(a.closed_at) END),
    'verification', jsonb_build_object(
      'status', a.verification_status,
      'evidence_level', a.evidence_level,
      'checks', coalesce((
        SELECT jsonb_agg(jsonb_build_object('check', c.chk, 'result', c.res, 'checked_at', c.at)
                         ORDER BY c.at COLLATE "C", c.chk COLLATE "C", c.res COLLATE "C")
          FROM (SELECT v.check AS chk, v.result AS res, public.receipt_time(v.checked_at) AS at
                  FROM public.verification_results v
                 WHERE v.org_id = a.org_id AND v.action_id = a.id
                   AND v.id::text IN (
                     -- The latest verification event first, then its cited ids (a LIMIT on the
                     -- expanded ids would keep only the first one).
                     SELECT jsonb_array_elements_text(
                              CASE WHEN jsonb_typeof(l.results) = 'array'
                                   THEN l.results ELSE '[]'::jsonb END)
                       FROM (SELECT e.data -> 'results' AS results
                               FROM public.action_events e
                              WHERE e.action_id = a.id AND e.axis = 'verification'
                              ORDER BY e.seq DESC
                              LIMIT 1) l)) c),
        '[]'::jsonb)))
    || CASE WHEN h.host IS NULL THEN '{}'::jsonb
            ELSE jsonb_build_object('target', jsonb_build_object('host', h.host)) END
    FROM public.actions a
    LEFT JOIN LATERAL (
      SELECT public.receipt_link_host(s.base_url) AS host
        FROM public.cms_sites s
       WHERE s.id = a.site_id AND s.org_id = a.org_id) h ON true
   WHERE a.id = p_action
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION receipt_time(timestamptz) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION receipt_payload_core(uuid) FROM PUBLIC;
--> statement-breakpoint
-- ADR-018a §2.5: what the worker signs, for the holder of a claimed signing job only. Refuses an
-- action of an erased org (LRR02 receipt_org_erased: the worker ends the job as done), a sandbox
-- action and an action whose execution is not closed (plain errors: no job is ever queued for
-- either). LRR01–LRR05 are the five refusal classes of ADR-018a §2.4.
CREATE FUNCTION receipt_sign_input(p_job uuid, p_claim uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  j public.jobs%ROWTYPE;
  a public.actions%ROWTYPE;
BEGIN
  SELECT * INTO j FROM public.jobs WHERE id = p_job AND app_org_visible(org_id);
  IF NOT FOUND OR j.kind NOT IN ('receipt_sign', 'receipt_resign') THEN
    RAISE EXCEPTION 'receipt_sign_input: only a signing job is read' USING ERRCODE = 'check_violation';
  END IF;
  PERFORM public.assert_job_claim(p_job, p_claim, j.kind, j.action_id, j.org_id,
    pg_catalog.clock_timestamp());
  IF EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = j.org_id) THEN
    RAISE EXCEPTION 'receipt_org_erased' USING ERRCODE = 'LRR02';
  END IF;
  SELECT * INTO a FROM public.actions WHERE id = j.action_id AND org_id = j.org_id;
  IF NOT FOUND OR a.sandbox THEN
    RAISE EXCEPTION 'receipt_sign_input: this action is not signed' USING ERRCODE = 'check_violation';
  END IF;
  IF a.execution_status NOT IN ('SUCCEEDED', 'FAILED', 'UNKNOWN') THEN
    RAISE EXCEPTION 'receipt_sign_input: the execution is not closed' USING ERRCODE = 'check_violation';
  END IF;
  RETURN public.receipt_payload_core(a.id);
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION receipt_sign_input(uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION receipt_sign_input(uuid, uuid) TO levyrail_worker;
