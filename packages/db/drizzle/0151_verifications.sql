CREATE TABLE "verification_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"verification_id" uuid NOT NULL,
	"type" text NOT NULL,
	"data" jsonb NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	CONSTRAINT "verification_events_type_known" CHECK ("verification_events"."type" IN ('verify_only.created', 'verify_only.completed', 'verify_only.rechecked')),
	CONSTRAINT "verification_events_data" CHECK (jsonb_typeof("verification_events"."data") = 'object' AND octet_length("verification_events"."data"::text) <= 4096)
);
--> statement-breakpoint
CREATE TABLE "verifications" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"agent_id" uuid,
	"api_key_id" uuid,
	"created_by_user_id" uuid,
	"type" text NOT NULL,
	"provider" text NOT NULL,
	"account_id" uuid,
	"object_id" text,
	"since" timestamp with time zone NOT NULL,
	"tier" text NOT NULL,
	"wait" text NOT NULL,
	"external" jsonb,
	"idempotency_key" text,
	"request_sha256" text,
	"expected_sha256" text NOT NULL,
	"payload" jsonb,
	"state" text NOT NULL,
	"verdict" text,
	"code" text,
	"failed" text,
	"matched_by" text,
	"decided_at" timestamp with time zone,
	"duplicate_of" uuid,
	"rechecks_of" uuid,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "verifications_tier_known" CHECK ("verifications"."tier" IN ('lite', 'full')),
	CONSTRAINT "verifications_wait_known" CHECK ("verifications"."wait" IN ('sync', 'async')),
	CONSTRAINT "verifications_state_known" CHECK ("verifications"."state" IN ('reading', 'done')),
	CONSTRAINT "verifications_verdict_known" CHECK ("verifications"."verdict" IS NULL OR "verifications"."verdict" IN ('VERIFIED', 'MISMATCH', 'NOT_FOUND', 'PENDING', 'UNVERIFIABLE')),
	CONSTRAINT "verifications_matched_by_known" CHECK ("verifications"."matched_by" IS NULL OR "verifications"."matched_by" IN ('reported', 'search')),
	CONSTRAINT "verifications_shape" CHECK ("verifications"."type" ~ '^[a-z][a-z0-9_]{0,31}\.[a-z][a-z0-9_]{0,63}$' AND "verifications"."provider" ~ '^[a-z][a-z0-9_]{0,31}$'
        AND ("verifications"."object_id" IS NULL OR ("verifications"."object_id" ~ '^[!-~]+$' AND octet_length("verifications"."object_id") <= 512))
        AND "verifications"."expected_sha256" ~ '^[0-9a-f]{64}$'
        AND ("verifications"."external" IS NULL OR (jsonb_typeof("verifications"."external") = 'object' AND octet_length("verifications"."external"::text) <= 1024))
        AND ("verifications"."payload" IS NULL OR (jsonb_typeof("verifications"."payload") = 'object' AND octet_length("verifications"."payload"::text) <= 65536))),
	CONSTRAINT "verifications_caller" CHECK (("verifications"."agent_id" IS NOT NULL AND "verifications"."api_key_id" IS NOT NULL AND "verifications"."created_by_user_id" IS NULL)
        OR ("verifications"."agent_id" IS NULL AND "verifications"."created_by_user_id" IS NOT NULL)),
	CONSTRAINT "verifications_request" CHECK (("verifications"."rechecks_of" IS NULL) = ("verifications"."idempotency_key" IS NOT NULL)
        AND ("verifications"."idempotency_key" IS NULL) = ("verifications"."request_sha256" IS NULL)
        AND ("verifications"."idempotency_key" IS NULL OR ("verifications"."idempotency_key" ~ '^[!-~]+$' AND octet_length("verifications"."idempotency_key") <= 300))
        AND ("verifications"."request_sha256" IS NULL OR "verifications"."request_sha256" ~ '^[0-9a-f]{64}$')),
	CONSTRAINT "verifications_verdict" CHECK (("verifications"."state" = 'done') = ("verifications"."verdict" IS NOT NULL)
        AND ("verifications"."verdict" IS NULL) = ("verifications"."code" IS NULL) AND ("verifications"."verdict" IS NULL) = ("verifications"."decided_at" IS NULL)
        AND ("verifications"."code" IS NULL OR "verifications"."code" ~ '^[a-z][a-z0-9_]{0,63}$')
        AND ("verifications"."failed" IS NULL OR ("verifications"."verdict" = 'MISMATCH' AND "verifications"."failed" ~ '^[a-z][a-z0-9_]{0,63}$'))
        AND ("verifications"."duplicate_of" IS NULL OR "verifications"."verdict" = 'VERIFIED')
        AND "verifications"."duplicate_of" IS DISTINCT FROM "verifications"."id" AND "verifications"."rechecks_of" IS DISTINCT FROM "verifications"."id")
);
--> statement-breakpoint
ALTER TABLE "verification_events" ADD CONSTRAINT "verification_events_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verification_events" ADD CONSTRAINT "verification_events_verification_id_verifications_id_fk" FOREIGN KEY ("verification_id") REFERENCES "public"."verifications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verifications" ADD CONSTRAINT "verifications_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verifications" ADD CONSTRAINT "verifications_agent_id_action_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."action_agents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verifications" ADD CONSTRAINT "verifications_api_key_id_api_keys_id_fk" FOREIGN KEY ("api_key_id") REFERENCES "public"."api_keys"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verifications" ADD CONSTRAINT "verifications_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verifications" ADD CONSTRAINT "verifications_account_id_connector_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."connector_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verifications" ADD CONSTRAINT "verifications_duplicate_of_verifications_id_fk" FOREIGN KEY ("duplicate_of") REFERENCES "public"."verifications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verifications" ADD CONSTRAINT "verifications_rechecks_of_verifications_id_fk" FOREIGN KEY ("rechecks_of") REFERENCES "public"."verifications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "verification_events_verification_idx" ON "verification_events" USING btree ("verification_id","occurred_at");--> statement-breakpoint
CREATE UNIQUE INDEX "verifications_agent_key" ON "verifications" USING btree ("org_id","agent_id","idempotency_key") WHERE "verifications"."agent_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "verifications_person_key" ON "verifications" USING btree ("org_id","idempotency_key") WHERE "verifications"."agent_id" IS NULL AND "verifications"."idempotency_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "verifications_org_created_idx" ON "verifications" USING btree ("org_id","created_at");--> statement-breakpoint
CREATE INDEX "verifications_object_idx" ON "verifications" USING btree ("org_id","provider","account_id","object_id");--> statement-breakpoint
CREATE INDEX "verifications_rechecks_idx" ON "verifications" USING btree ("rechecks_of");--> statement-breakpoint
-- Hand-written from here. ADR-032 §3.9 (verify only), the tables; their functions follow in the
-- next migration.
-- * A tenant role reads its org's rows (RLS, app_org_visible) and writes none: every write is by
--   an owner function (a guard refuses any other writer, even after a grant added by mistake).
-- * verifications: a new row is `reading`, on the database clock. Its one change of state is
--   `reading` → `done`, which writes the verdict, its code, `failed`, `matched_by`, `duplicate_of`
--   and `decided_at` (database clock) once, and may clear `payload`. After that the only change is
--   clearing `payload` (§3.5), or the erasure of `payload` and `external`. No row is deleted.
-- * The account is of the row's org and provider; a re-check names a `done` verification of the
--   same org, type, provider, account, object, `since`, `expected_sha256` and caller (§3.7).
-- * verification_events: append-only, of a verification of the same org, on the database clock.
REVOKE ALL ON "verifications", "verification_events" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON "verifications", "verification_events" TO levyrail_app;
--> statement-breakpoint
ALTER TABLE "verifications" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "verification_events" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY verifications_read ON "verifications" FOR SELECT TO levyrail_app
  USING (app_org_visible(org_id));
--> statement-breakpoint
CREATE POLICY verification_events_read ON "verification_events" FOR SELECT TO levyrail_app
  USING (app_org_visible(org_id));
--> statement-breakpoint
-- True when the caller is the owner of p_tbl, as an owner function runs.
CREATE FUNCTION verification_writer_is_owner(p_tbl regclass) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT current_user = (SELECT pg_catalog.pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c
                          WHERE c.oid = p_tbl);
$$;
--> statement-breakpoint
CREATE FUNCTION verifications_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  orig public.verifications%ROWTYPE;
  fixed text[] := ARRAY['id', 'org_id', 'agent_id', 'api_key_id', 'created_by_user_id', 'type',
    'provider', 'account_id', 'object_id', 'since', 'tier', 'wait', 'external', 'idempotency_key',
    'request_sha256', 'expected_sha256', 'rechecks_of', 'created_at'];
BEGIN
  IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
    RAISE EXCEPTION 'verifications: a verification is never deleted' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NOT public.verification_writer_is_owner('public.verifications'::regclass) THEN
    RAISE EXCEPTION 'verifications: written by the verification functions only'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'reading' OR NEW.duplicate_of IS NOT NULL THEN
      RAISE EXCEPTION 'verifications: a new verification is reading, with no verdict'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.account_id IS NOT NULL AND NOT EXISTS (
         SELECT 1 FROM public.connector_accounts a
          WHERE a.id = NEW.account_id AND a.org_id = NEW.org_id AND a.provider = NEW.provider) THEN
      PERFORM public.reject_cross_org('account_id');
    END IF;
    IF NEW.rechecks_of IS NOT NULL THEN
      SELECT * INTO orig FROM public.verifications v WHERE v.id = NEW.rechecks_of;
      IF orig.state IS DISTINCT FROM 'done'
         OR (orig.org_id, orig.type, orig.provider, orig.account_id, orig.object_id, orig.since,
             orig.expected_sha256, orig.agent_id, orig.api_key_id, orig.created_by_user_id)
            IS DISTINCT FROM
            (NEW.org_id, NEW.type, NEW.provider, NEW.account_id, NEW.object_id, NEW.since,
             NEW.expected_sha256, NEW.agent_id, NEW.api_key_id, NEW.created_by_user_id) THEN
        RAISE EXCEPTION 'verifications: a re-check repeats a done verification of the same claim and caller'
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    NEW.created_at := clock_timestamp();
    RETURN NEW;
  END IF;
  IF current_setting('levyrail.erasure', true) = 'on'
     AND public.erasure_change_ok(TG_TABLE_NAME, to_jsonb(OLD), to_jsonb(NEW)) THEN
    RETURN NEW;
  END IF;
  IF (SELECT bool_or(to_jsonb(OLD) -> f IS DISTINCT FROM to_jsonb(NEW) -> f) FROM unnest(fixed) f)
     OR NOT ((OLD.payload IS NOT DISTINCT FROM NEW.payload) OR NEW.payload IS NULL) THEN
    RAISE EXCEPTION 'verifications: only the verdict, once, and the clearing of payload'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.state = 'reading' AND NEW.state = 'done' THEN
    NEW.decided_at := clock_timestamp();
    RETURN NEW;
  END IF;
  IF (OLD.state, OLD.verdict, OLD.code, OLD.failed, OLD.matched_by, OLD.decided_at, OLD.duplicate_of)
     IS DISTINCT FROM
     (NEW.state, NEW.verdict, NEW.code, NEW.failed, NEW.matched_by, NEW.decided_at, NEW.duplicate_of) THEN
    RAISE EXCEPTION 'verifications: the verdict is written once, when the state becomes done'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER verifications_0_guard BEFORE INSERT OR UPDATE OR DELETE ON "verifications"
  FOR EACH ROW EXECUTE FUNCTION verifications_guard();
--> statement-breakpoint
CREATE TRIGGER verifications_no_truncate BEFORE TRUNCATE ON "verifications"
  FOR EACH STATEMENT EXECUTE FUNCTION verifications_guard();
--> statement-breakpoint
CREATE TRIGGER verifications_same_org BEFORE INSERT OR UPDATE ON "verifications"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('agent_id:action_agents', 'api_key_id:api_keys',
    'created_by_user_id:users', 'duplicate_of:verifications', 'rechecks_of:verifications');
--> statement-breakpoint
-- An erased org's new rows (a re-check after the erasure) hold no content (§3.5: payload_gone).
CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON "verifications"
  FOR EACH ROW EXECUTE FUNCTION erasure_guard('tombstone', 'external', 'payload');
--> statement-breakpoint
INSERT INTO "erasure_columns" ("tbl", "col", "kind", "pos") VALUES
  ('verifications', 'external', 'plain', 1), ('verifications', 'payload', 'plain', 2);
--> statement-breakpoint
CREATE FUNCTION verification_events_writer() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NOT public.verification_writer_is_owner('public.verification_events'::regclass) THEN
    RAISE EXCEPTION 'verification_events: written by the verification functions only'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  NEW.occurred_at := clock_timestamp();
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER verification_events_0_writer BEFORE INSERT ON "verification_events"
  FOR EACH ROW EXECUTE FUNCTION verification_events_writer();
--> statement-breakpoint
CREATE TRIGGER verification_events_append_only BEFORE UPDATE OR DELETE ON "verification_events"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER verification_events_no_truncate BEFORE TRUNCATE ON "verification_events"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER verification_events_same_org BEFORE INSERT ON "verification_events"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('verification_id:verifications');
--> statement-breakpoint
REVOKE ALL ON FUNCTION verification_writer_is_owner(regclass), verifications_guard(),
  verification_events_writer() FROM PUBLIC;
