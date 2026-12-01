-- LEV-006 (issue #191, ADR-005 §2.9; docs/lev-006/spec-api-key-events.md): who created and who
-- revoked an API key, the limit of live keys per org, and the account's audit trail.
--   * api_keys.created_by_user_id / revoked_by_user_id: the person behind the change. Null for
--     every existing row, for keys made by scripts and for a revocation with no person.
--   * A key created by a person is created in the org of the transaction only, belongs to that
--     person when it is a human key, and is counted against levyrail.max_live_keys (a value the
--     API passes from its configuration, like the daily action quota of 0029) under a row lock.
--   * Every create and every revocation writes its auth_events row in the same transaction
--     (hard rule 3), from a trigger: the app role cannot insert into auth_events itself.
-- Keys without a creator, the two-argument revoke_api_key() and api_key_events behave as before.
ALTER TABLE "api_keys" ADD COLUMN "created_by_user_id" uuid;--> statement-breakpoint
ALTER TABLE "api_keys" ADD COLUMN "revoked_by_user_id" uuid;--> statement-breakpoint
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_revoked_by_user_id_users_id_fk" FOREIGN KEY ("revoked_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_revoker_needs_revocation" CHECK ("api_keys"."revoked_by_user_id" IS NULL OR "api_keys"."revoked_at" IS NOT NULL);
--> statement-breakpoint
-- The guard of 0013, with the two new columns: the creator never changes; the revoker may be
-- set only in the one revocation, and is a user of the key's org (hard rule 2).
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
-- A new key. Sorted before api_keys_principal_same_org, so the own-org rule runs first.
-- Without a creator nothing changes (scripts, seeds, tests). With one:
--   1. the key's org is the org of this transaction (no key minted in a client's org);
--   2. the creator is a user of that org, and a human key is the creator's own;
--   3. the transaction names the limit; the org's row is locked (a row lock, held to commit, so
--      concurrent creates queue here) and the live keys are counted after the lock.
-- READ COMMITTED only: under an older snapshot the count would miss a key committed since.
-- Lock order: the organizations row, then api_keys rows. A transaction that both creates a key
-- with a creator and revokes a key must create first (or two of them can deadlock).
-- The limit and the attribution are a product rule kept for honest API code, not a boundary
-- against the app role itself: that role names the limit and may insert a key with no creator.
CREATE FUNCTION check_api_key_creator() RETURNS trigger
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
    WHERE k.org_id = NEW.org_id AND k.revoked_at IS NULL;
  IF live >= raw::integer THEN
    RAISE EXCEPTION 'api_keys: key limit reached' USING ERRCODE = 'LRK01';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER api_keys_created_by BEFORE INSERT ON "api_keys"
  FOR EACH ROW EXECUTE FUNCTION check_api_key_creator();
--> statement-breakpoint
-- The audit trail: one auth_events row per create and per revocation, in the transaction of the
-- change. SECURITY DEFINER because no runtime role may insert into auth_events.
CREATE FUNCTION record_api_key_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO public.auth_events (id, org_id, kind, user_id, api_key_id, occurred_at)
      VALUES (gen_random_uuid(), NEW.org_id, 'api_key_created', NEW.created_by_user_id, NEW.id, NEW.created_at);
  ELSIF OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL THEN
    INSERT INTO public.auth_events (id, org_id, kind, user_id, api_key_id, occurred_at)
      VALUES (gen_random_uuid(), NEW.org_id, 'api_key_revoked', NEW.revoked_by_user_id, NEW.id, NEW.revoked_at);
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER api_keys_record_event AFTER INSERT OR UPDATE ON "api_keys"
  FOR EACH ROW EXECUTE FUNCTION record_api_key_event();
--> statement-breakpoint
-- revoke_api_key with the person who revokes (null: none). As the two-argument form of 0011:
-- a key that is not visible is 'not found'; an already revoked key changes nothing.
CREATE FUNCTION revoke_api_key(key_id uuid, at timestamptz, by_user uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  k public.api_keys%ROWTYPE;
BEGIN
  SELECT * INTO k FROM public.api_keys WHERE id = key_id FOR UPDATE;
  IF k.id IS NULL OR NOT public.app_org_visible(k.org_id) THEN
    RAISE EXCEPTION 'api key % not found', key_id USING ERRCODE = 'no_data_found';
  END IF;
  IF k.revoked_at IS NOT NULL THEN
    RETURN 'already_revoked';
  END IF;
  PERFORM set_config('levyrail.api_key_revoke', 'on', true);
  UPDATE public.api_keys SET revoked_at = at, revoked_by_user_id = by_user WHERE id = key_id;
  PERFORM set_config('levyrail.api_key_revoke', 'off', true);
  INSERT INTO public.api_key_events (id, org_id, api_key_id, kind, occurred_at)
    VALUES (gen_random_uuid(), k.org_id, key_id, 'revoked', at);
  RETURN 'revoked';
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION revoke_api_key(key_id uuid, at timestamptz) RETURNS text
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT public.revoke_api_key(key_id, at, NULL::uuid)
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION revoke_api_key(uuid, timestamptz, uuid), check_api_key_creator(), record_api_key_event() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION revoke_api_key(uuid, timestamptz, uuid) TO levyrail_app;
