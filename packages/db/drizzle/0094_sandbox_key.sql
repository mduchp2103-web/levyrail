-- Custom SQL migration file, put your code below! --
-- ADR-014 §2.1: the key lookup also answers whether the key is a sandbox key, so that the
-- principal of a request carries the kind of its key. find_api_key of 0070 with `sandbox`. The
-- return type changes, so the function is made anew, with the same owner rights and grant.
DROP FUNCTION find_api_key(text);
--> statement-breakpoint
CREATE FUNCTION find_api_key(p_prefix text)
RETURNS TABLE (id uuid, org_id uuid, secret_hash text, scopes text[], revoked_at timestamptz,
               agent_id uuid, user_id uuid, locked boolean, expired boolean, sandbox boolean)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT k.id, k.org_id, k.secret_hash, k.scopes, k.revoked_at, k.agent_id, k.user_id,
         public.org_locked(k.org_id),
         k.expires_at IS NOT NULL AND k.expires_at <= statement_timestamp(),
         k.sandbox
  FROM public.api_keys k WHERE k.prefix = p_prefix
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION find_api_key(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION find_api_key(text) TO levyrail_app;
