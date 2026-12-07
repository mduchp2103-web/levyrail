ALTER TABLE "api_keys" ADD COLUMN "expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "auth_events" ADD COLUMN "key_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_expiry_after_creation" CHECK ("api_keys"."expires_at" IS NULL OR "api_keys"."expires_at" > "api_keys"."created_at");--> statement-breakpoint
ALTER TABLE "auth_events" ADD CONSTRAINT "auth_events_key_expiry_on_create" CHECK ("auth_events"."key_expires_at" IS NULL OR "auth_events"."kind" = 'api_key_created');
--> statement-breakpoint
-- A trial agent key that expires 24 hours after it was made (ADR-005 §10). Hand-written part.
-- * api_keys.expires_at: null for every key but a trial key. Written once, by the insert; no
--   function changes it afterwards (guard_api_keys below), so "expired" is a fact of the row and
--   of the clock. Nothing sweeps: `revoked_at` stays what a person did.
-- * Only an agent key expires, and exactly 24 hours after `created_at`: the caller chooses
--   nothing about the time (check_api_key_expiry, for every writer, the owner included).
-- * find_api_key answers `expired` from the clock of the statement that reads the key, never the
--   API process's clock. verifyApiKey treats it like a revocation.
-- * The limit of live keys counts "unrevoked and not expired".
-- * The audit event of the create carries the expiry (auth_events.key_expires_at; null for a key
--   with none). Expiry itself writes no event: no event is written by the clock.
CREATE FUNCTION check_api_key_expiry() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.expires_at IS NULL THEN
    RETURN NEW;
  END IF;
  IF NEW.agent_id IS NULL THEN
    RAISE EXCEPTION 'api_keys: only an agent key expires' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.expires_at IS DISTINCT FROM NEW.created_at + interval '24 hours' THEN
    RAISE EXCEPTION 'api_keys: a trial key expires 24 hours after it is created'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION check_api_key_expiry() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER api_keys_expiry BEFORE INSERT ON "api_keys"
  FOR EACH ROW EXECUTE FUNCTION check_api_key_expiry();
--> statement-breakpoint
-- The guard of 0033, with expires_at among the columns that never change.
CREATE OR REPLACE FUNCTION guard_api_keys() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'table % is append-only: % is not allowed', TG_TABLE_NAME, TG_OP
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF current_setting('levyrail.api_key_revoke', true) IS DISTINCT FROM 'on'
     OR OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL
     OR NEW.id <> OLD.id OR NEW.org_id <> OLD.org_id OR NEW.prefix <> OLD.prefix
     OR NEW.secret_hash <> OLD.secret_hash OR NEW.scopes <> OLD.scopes
     OR NEW.created_at <> OLD.created_at
     OR NEW.expires_at IS DISTINCT FROM OLD.expires_at
     OR NEW.agent_id IS DISTINCT FROM OLD.agent_id OR NEW.user_id IS DISTINCT FROM OLD.user_id
     OR NEW.created_by_user_id IS DISTINCT FROM OLD.created_by_user_id
     OR OLD.revoked_by_user_id IS NOT NULL THEN
    RAISE EXCEPTION 'api_keys: the only allowed change is a revocation through revoke_api_key()'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.revoked_by_user_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM public.users u WHERE u.id = NEW.revoked_by_user_id AND u.org_id = NEW.org_id) THEN
    RAISE EXCEPTION 'api_keys: the revoker is not a user of the key''s organization'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
-- check_api_key_creator of 0033; the one change is the count: an expired key is not live.
CREATE OR REPLACE FUNCTION check_api_key_creator() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  raw text;
  live integer;
BEGIN
  IF NEW.revoked_by_user_id IS NOT NULL THEN
    RAISE EXCEPTION 'api_keys: a key is created without a revoker' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.created_by_user_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF NEW.org_id IS DISTINCT FROM public.app_current_org_id() THEN
    RAISE EXCEPTION 'api_keys: a person creates keys in the organization of the session only'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.users u
                 WHERE u.id = NEW.created_by_user_id AND u.org_id = NEW.org_id) THEN
    RAISE EXCEPTION 'api_keys: the creator is not a user of the key''s organization'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.user_id IS NOT NULL AND NEW.user_id <> NEW.created_by_user_id THEN
    RAISE EXCEPTION 'api_keys: a human key belongs to the user who creates it'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'api_keys: a key is created live' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'api_keys: a person creates keys under READ COMMITTED only'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  raw := current_setting('levyrail.max_live_keys', true);
  IF raw IS NULL OR raw !~ '^[0-9]{1,4}$' OR raw::integer NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'api_keys: levyrail.max_live_keys is not set to 1..1000 in this transaction'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM 1 FROM public.organizations o WHERE o.id = NEW.org_id FOR NO KEY UPDATE;
  SELECT count(*) INTO live FROM public.api_keys k
    WHERE k.org_id = NEW.org_id AND k.revoked_at IS NULL
      AND (k.expires_at IS NULL OR k.expires_at > statement_timestamp());
  IF live >= raw::integer THEN
    RAISE EXCEPTION 'api_keys: key limit reached' USING ERRCODE = 'LRK01';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
-- record_api_key_event of 0033; the create event now carries the key's expiry.
CREATE OR REPLACE FUNCTION record_api_key_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO public.auth_events (id, org_id, kind, user_id, api_key_id, occurred_at, key_expires_at)
      VALUES (gen_random_uuid(), NEW.org_id, 'api_key_created', NEW.created_by_user_id, NEW.id,
              NEW.created_at, NEW.expires_at);
  ELSIF OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL THEN
    INSERT INTO public.auth_events (id, org_id, kind, user_id, api_key_id, occurred_at)
      VALUES (gen_random_uuid(), NEW.org_id, 'api_key_revoked', NEW.revoked_by_user_id, NEW.id, NEW.revoked_at);
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
-- find_api_key of 0043 with `expired`. The return type changes, so the function is made anew.
DROP FUNCTION find_api_key(text);
--> statement-breakpoint
CREATE FUNCTION find_api_key(p_prefix text)
RETURNS TABLE (id uuid, org_id uuid, secret_hash text, scopes text[], revoked_at timestamptz,
               agent_id uuid, user_id uuid, locked boolean, expired boolean)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT k.id, k.org_id, k.secret_hash, k.scopes, k.revoked_at, k.agent_id, k.user_id,
         public.org_locked(k.org_id),
         k.expires_at IS NOT NULL AND k.expires_at <= statement_timestamp()
  FROM public.api_keys k WHERE k.prefix = p_prefix
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION find_api_key(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION find_api_key(text) TO levyrail_app;
