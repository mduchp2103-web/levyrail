CREATE TABLE "api_key_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"api_key_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "api_key_events_kind_known" CHECK ("api_key_events"."kind" IN ('revoked'))
);
--> statement-breakpoint
CREATE TABLE "api_keys" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"prefix" text NOT NULL,
	"secret_hash" text NOT NULL,
	"scopes" text[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "api_keys_prefix_unique" UNIQUE("prefix"),
	CONSTRAINT "api_keys_prefix_format" CHECK ("api_keys"."prefix" ~ '^lr_(test|live)_[0-9a-z]{8}$'),
	CONSTRAINT "api_keys_secret_hash_sha256" CHECK ("api_keys"."secret_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "api_keys_scopes_known" CHECK (cardinality("api_keys"."scopes") > 0 AND "api_keys"."scopes" <@ ARRAY['quotes:write', 'quotes:bind', 'events:write', 'connectors:write', 'receipts:read', 'settings:write']::text[])
);
--> statement-breakpoint
CREATE TABLE "idempotency_keys" (
	"org_id" uuid NOT NULL,
	"key" text NOT NULL,
	"method" text NOT NULL,
	"path" text NOT NULL,
	"fingerprint" text NOT NULL,
	"state" text NOT NULL,
	"response_status" integer,
	"response_body" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "idempotency_keys_org_id_key_pk" PRIMARY KEY("org_id","key"),
	CONSTRAINT "idempotency_keys_fingerprint_sha256" CHECK ("idempotency_keys"."fingerprint" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "idempotency_keys_state_known" CHECK ("idempotency_keys"."state" IN ('in_flight', 'completed')),
	CONSTRAINT "idempotency_keys_completed_has_response" CHECK (("idempotency_keys"."state" = 'completed') = ("idempotency_keys"."response_status" IS NOT NULL)),
	CONSTRAINT "idempotency_keys_ttl_min_24h" CHECK ("idempotency_keys"."expires_at" >= "idempotency_keys"."created_at" + interval '24 hours')
);
--> statement-breakpoint
ALTER TABLE "api_key_events" ADD CONSTRAINT "api_key_events_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "api_key_events" ADD CONSTRAINT "api_key_events_api_key_id_api_keys_id_fk" FOREIGN KEY ("api_key_id") REFERENCES "public"."api_keys"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "idempotency_keys" ADD CONSTRAINT "idempotency_keys_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "api_keys_org_idx" ON "api_keys" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "idempotency_keys_expires_idx" ON "idempotency_keys" USING btree ("expires_at");
--> statement-breakpoint
-- Brief 15 PR A. API keys: tenant-isolated; the only change is the revocation, through revoke_api_key().
GRANT SELECT, INSERT ON api_keys TO levyrail_app;
--> statement-breakpoint
GRANT SELECT ON api_key_events TO levyrail_app;
--> statement-breakpoint
ALTER TABLE "api_keys" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY api_keys_tenant ON "api_keys" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
ALTER TABLE "api_key_events" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY api_key_events_tenant ON "api_key_events" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER api_key_events_append_only BEFORE UPDATE OR DELETE ON "api_key_events"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER api_key_events_append_only_truncate BEFORE TRUNCATE ON "api_key_events"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION guard_api_keys() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'table % is append-only: % is not allowed', TG_TABLE_NAME, TG_OP
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF current_setting('levyrail.api_key_revoke', true) IS DISTINCT FROM 'on'
     OR OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL
     OR NEW.id <> OLD.id OR NEW.org_id <> OLD.org_id OR NEW.prefix <> OLD.prefix
     OR NEW.secret_hash <> OLD.secret_hash OR NEW.scopes <> OLD.scopes
     OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'api_keys: the only allowed change is a revocation through revoke_api_key()'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER api_keys_guard BEFORE UPDATE OR DELETE ON "api_keys"
  FOR EACH ROW EXECUTE FUNCTION guard_api_keys();
--> statement-breakpoint
CREATE TRIGGER api_keys_guard_truncate BEFORE TRUNCATE ON "api_keys"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION check_api_key_event_same_org() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF org_of('api_keys', NEW.api_key_id) IS DISTINCT FROM NEW.org_id THEN
    PERFORM reject_cross_org('api_key_id');
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER api_key_events_same_org BEFORE INSERT ON "api_key_events"
  FOR EACH ROW EXECUTE FUNCTION check_api_key_event_same_org();
--> statement-breakpoint
-- Authentication happens before the org is known, so the lookup by public prefix bypasses RLS.
-- It returns the stored HMAC only; the pepper never reaches the database.
CREATE OR REPLACE FUNCTION find_api_key(p_prefix text)
RETURNS TABLE (id uuid, org_id uuid, secret_hash text, scopes text[], revoked_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT k.id, k.org_id, k.secret_hash, k.scopes, k.revoked_at FROM public.api_keys k WHERE k.prefix = p_prefix
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION find_api_key(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION find_api_key(text) TO levyrail_app;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION revoke_api_key(key_id uuid, at timestamptz) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  k api_keys%ROWTYPE;
BEGIN
  SELECT * INTO k FROM api_keys WHERE id = key_id FOR UPDATE;
  IF k.id IS NULL OR NOT app_org_visible(k.org_id) THEN
    RAISE EXCEPTION 'api key % not found', key_id USING ERRCODE = 'no_data_found';
  END IF;
  IF k.revoked_at IS NOT NULL THEN
    RETURN 'already_revoked';
  END IF;
  PERFORM set_config('levyrail.api_key_revoke', 'on', true);
  UPDATE api_keys SET revoked_at = at WHERE id = key_id;
  PERFORM set_config('levyrail.api_key_revoke', 'off', true);
  INSERT INTO api_key_events (id, org_id, api_key_id, kind, occurred_at)
    VALUES (gen_random_uuid(), k.org_id, key_id, 'revoked', at);
  RETURN 'revoked';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION revoke_api_key(uuid, timestamptz) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION revoke_api_key(uuid, timestamptz) TO levyrail_app;
--> statement-breakpoint
-- idempotency_keys is a buffer, not a ledger: rows are completed (UPDATE) and expire (DELETE).
GRANT SELECT, INSERT, UPDATE, DELETE ON idempotency_keys TO levyrail_app;
--> statement-breakpoint
ALTER TABLE "idempotency_keys" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY idempotency_keys_tenant ON "idempotency_keys" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
CREATE OR REPLACE FUNCTION purge_expired_idempotency(at timestamptz) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE n bigint;
BEGIN
  DELETE FROM idempotency_keys WHERE expires_at <= at;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION purge_expired_idempotency(timestamptz) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION purge_expired_idempotency(timestamptz) TO levyrail_app;
