-- ADR-018a PR 2b-i (§2.5, §2.6; ADR-018 §2): the builder of the signed payload. The worker
-- claims a receipt job, reads the payload's fields from receipt_sign_input, adds iss and
-- receipt_version, signs, and hands the bytes to the writer (PR 2b-ii). One builder,
-- receipt_payload_core, serves both, so the bytes signed and the bytes checked come from one place.
--
-- receipt_public_host: the public-host rule of the public receipt (spec §6.6; contract PublicHost in
-- packages/contracts/src/api/auth.ts, with apps/api hostWithoutPort), ported to SQL. Its definition
-- is the shared vectors file packages/contracts/test-vectors/public-host.json: the contract test and
-- the DB test both read that file only. NULL means "not public": the payload then has no target host.
CREATE FUNCTION receipt_public_host(p_host text) RETURNS text
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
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
-- The host of a stored evidence URL. The verifier stores bounded-http's cleanUrl
-- (`${protocol}//${host}${pathname}`), so the host is already WHATWG-normalised (lower case,
-- punycode, default port dropped). Only https counts; anything else has no host.
CREATE FUNCTION receipt_link_host(p_url text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT public.receipt_public_host(substring(p_url FROM '^https://([^/?#@]+)(?:[/?#]|$)'))
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION receipt_public_host(text) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION receipt_link_host(text) FROM PUBLIC;
