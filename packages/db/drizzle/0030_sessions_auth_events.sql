-- LEV-006, need-migration issue #191 slice A2 (ADR-005 §2.3, §2.8; ADR-005a): sessions and the
-- append-only log of account events.
-- * sessions: no grant to any runtime role (RLS on, no policy). A request reads its session
--   through resolve_session(), which needs the hash of the cookie's secret, and ends it through
--   revoke_session(). Sessions are created only by the sign-in function of levyrail_auth (a later
--   slice); no function here creates one.
-- * auth_events: a tenant reads its own rows; no runtime role inserts. Each row is written by the
--   function that makes the change it records, in the same transaction (hard rule 3). Nobody,
--   the owner included, updates or deletes a row (housekeeping arrives with issue #191 point 12).
CREATE TABLE "auth_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"user_id" uuid,
	"api_key_id" uuid,
	"occurred_at" timestamp with time zone NOT NULL,
	CONSTRAINT "auth_events_kind_known" CHECK ("auth_events"."kind" IN ('account_created', 'signed_in', 'signed_out', 'api_key_created', 'api_key_revoked', 'account_locked', 'account_unlocked', 'receipt_published', 'receipt_withdrawn')),
	CONSTRAINT "auth_events_kind_refs" CHECK (("auth_events"."kind" NOT IN ('signed_in', 'signed_out') OR "auth_events"."user_id" IS NOT NULL) AND ("auth_events"."kind" NOT IN ('api_key_created', 'api_key_revoked') OR "auth_events"."api_key_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "sessions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"person_id" uuid NOT NULL,
	"secret_hash" text NOT NULL,
	"ip_hmac" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "sessions_secret_hash_sha256" CHECK ("sessions"."secret_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "sessions_ip_hmac_sha256" CHECK ("sessions"."ip_hmac" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "sessions_times" CHECK ("sessions"."expires_at" > "sessions"."created_at" AND "sessions"."expires_at" <= "sessions"."created_at" + interval '8 hours' AND ("sessions"."revoked_at" IS NULL OR "sessions"."revoked_at" >= "sessions"."created_at"))
);
--> statement-breakpoint
ALTER TABLE "auth_events" ADD CONSTRAINT "auth_events_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_events" ADD CONSTRAINT "auth_events_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_events" ADD CONSTRAINT "auth_events_api_key_id_api_keys_id_fk" FOREIGN KEY ("api_key_id") REFERENCES "public"."api_keys"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "auth_events_org_idx" ON "auth_events" USING btree ("org_id","occurred_at");--> statement-breakpoint
CREATE INDEX "sessions_org_idx" ON "sessions" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "sessions_expires_idx" ON "sessions" USING btree ("expires_at");
--> statement-breakpoint
REVOKE ALL ON "sessions", "auth_events" FROM PUBLIC;
--> statement-breakpoint
ALTER TABLE "sessions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "auth_events" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT ON "auth_events" TO levyrail_app;
--> statement-breakpoint
CREATE POLICY auth_events_tenant ON "auth_events" FOR SELECT TO levyrail_app
  USING (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER auth_events_append_only BEFORE UPDATE OR DELETE ON "auth_events"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER auth_events_append_only_truncate BEFORE TRUNCATE ON "auth_events"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER auth_events_same_org BEFORE INSERT ON "auth_events"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('user_id:users', 'api_key_id:api_keys');
--> statement-breakpoint
-- A session belongs to one user of exactly its org, and that user is exactly its person: the
-- tenant scope of every request made with the cookie comes from this row (hard rule 2).
-- After creation the only UPDATE is the revocation, once. (Rows are deleted only by the owner:
-- the housekeeping function of issue #191 point 12, 90 days after a session ended.)
CREATE FUNCTION guard_sessions() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NOT EXISTS (SELECT 1 FROM public.users u
                   WHERE u.id = NEW.user_id AND u.org_id = NEW.org_id AND u.person_id = NEW.person_id) THEN
      RAISE EXCEPTION 'sessions: the user is not this person in this organization'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF NEW.revoked_at IS NOT NULL THEN
      RAISE EXCEPTION 'sessions: a session is created live' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL
     OR (to_jsonb(NEW) - 'revoked_at') IS DISTINCT FROM (to_jsonb(OLD) - 'revoked_at') THEN
    RAISE EXCEPTION 'sessions: the only allowed change is one revocation'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER sessions_guard BEFORE INSERT OR UPDATE ON "sessions"
  FOR EACH ROW EXECUTE FUNCTION guard_sessions();
--> statement-breakpoint
CREATE TRIGGER sessions_no_truncate BEFORE TRUNCATE ON "sessions"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
-- resolve_session: the pre-tenant lookup of a request's cookie. A row comes back only when the
-- id AND the hash of the secret both match, so knowing a session id alone reveals nothing, and
-- the stored hash never leaves the database. `active` is decided on the database clock: not
-- revoked, not expired, person not deleted. An ended session still returns its row (the caller
-- answers 401 and may clear the cookie); a wrong hash or id returns none.
-- The secret is 32 random bytes, so comparing its hash with `=` leaks nothing useful by timing.
CREATE FUNCTION resolve_session(p_id uuid, p_secret_hash text)
RETURNS TABLE(org_id uuid, user_id uuid, person_id uuid, created_at timestamptz,
              expires_at timestamptz, revoked_at timestamptz, active boolean)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT s.org_id, s.user_id, s.person_id, s.created_at, s.expires_at, s.revoked_at,
         s.revoked_at IS NULL AND s.expires_at > clock_timestamp()
           AND NOT EXISTS (SELECT 1 FROM public.people p
                           WHERE p.id = s.person_id AND p.deleted_at IS NOT NULL)
  FROM public.sessions s
  WHERE s.id = p_id AND s.secret_hash = p_secret_hash
$$;
--> statement-breakpoint
-- revoke_session: ends a session of the org of this transaction (app.org_id, which the caller
-- took from resolve_session) and records `signed_out`, in one transaction. A session of another
-- org, an unknown id or an already revoked session changes nothing and returns false.
CREATE FUNCTION revoke_session(p_id uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o uuid := public.app_current_org_id();
  u uuid;
  t timestamptz;
BEGIN
  IF o IS NULL THEN
    RAISE EXCEPTION 'revoke_session: no organization in this session' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE public.sessions s SET revoked_at = greatest(clock_timestamp(), s.created_at)
    WHERE s.id = p_id AND s.org_id = o AND s.revoked_at IS NULL
    RETURNING s.user_id, s.revoked_at INTO u, t;
  IF u IS NULL THEN
    RETURN false;
  END IF;
  INSERT INTO public.auth_events (id, org_id, kind, user_id, occurred_at)
    VALUES (gen_random_uuid(), o, 'signed_out', u, t);
  RETURN true;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION guard_sessions(), resolve_session(uuid, text), revoke_session(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION resolve_session(uuid, text) TO levyrail_app;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION revoke_session(uuid) TO levyrail_app;
