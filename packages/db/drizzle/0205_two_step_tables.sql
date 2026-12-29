ALTER TABLE "users" ADD CONSTRAINT "users_id_org_id_key" UNIQUE("id","org_id");--> statement-breakpoint
CREATE TABLE "org_two_step_policy" (
	"org_id" uuid PRIMARY KEY NOT NULL,
	"required" boolean NOT NULL,
	"set_by_user_id" uuid NOT NULL,
	"set_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "person_recovery_codes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"totp_id" uuid NOT NULL,
	"person_id" uuid NOT NULL,
	"code_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"used_at" timestamp with time zone,
	CONSTRAINT "person_recovery_codes_code_hash_unique" UNIQUE("code_hash"),
	CONSTRAINT "person_recovery_codes_code_hash_sha256" CHECK ("person_recovery_codes"."code_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "person_recovery_codes_used" CHECK ("person_recovery_codes"."used_at" IS NULL OR "person_recovery_codes"."used_at" >= "person_recovery_codes"."created_at")
);
--> statement-breakpoint
CREATE TABLE "person_totp" (
	"id" uuid PRIMARY KEY NOT NULL,
	"person_id" uuid NOT NULL,
	"secret_sealed" "bytea" NOT NULL,
	"secret_nonce" "bytea" NOT NULL,
	"kek_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"confirmed_at" timestamp with time zone,
	"removed_at" timestamp with time zone,
	"last_step" bigint,
	CONSTRAINT "person_totp_id_person_key" UNIQUE("id","person_id"),
	CONSTRAINT "person_totp_sealed" CHECK (octet_length("person_totp"."secret_sealed") BETWEEN 36 AND 80 AND octet_length("person_totp"."secret_nonce") = 12),
	CONSTRAINT "person_totp_kek_id" CHECK ("person_totp"."kek_id" ~ '^kek-[0-9a-f]{16}$'),
	CONSTRAINT "person_totp_times" CHECK (("person_totp"."confirmed_at" IS NULL OR "person_totp"."confirmed_at" >= "person_totp"."created_at") AND ("person_totp"."removed_at" IS NULL OR "person_totp"."removed_at" >= "person_totp"."created_at") AND (("person_totp"."confirmed_at" IS NULL) = ("person_totp"."last_step" IS NULL))),
	CONSTRAINT "person_totp_last_step" CHECK ("person_totp"."last_step" IS NULL OR "person_totp"."last_step" > 0)
);
--> statement-breakpoint
CREATE TABLE "two_step_pending" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"person_id" uuid NOT NULL,
	"secret_hash" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"tries" smallint DEFAULT 0 NOT NULL,
	"done_at" timestamp with time zone,
	"session_id" uuid,
	CONSTRAINT "two_step_pending_secret_hash_sha256" CHECK ("two_step_pending"."secret_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "two_step_pending_times" CHECK ("two_step_pending"."expires_at" > "two_step_pending"."created_at" AND "two_step_pending"."expires_at" <= "two_step_pending"."created_at" + interval '10 minutes' AND ("two_step_pending"."done_at" IS NULL OR "two_step_pending"."done_at" >= "two_step_pending"."created_at")),
	CONSTRAINT "two_step_pending_tries" CHECK ("two_step_pending"."tries" BETWEEN 0 AND 5),
	CONSTRAINT "two_step_pending_done" CHECK (("two_step_pending"."done_at" IS NULL) = ("two_step_pending"."session_id" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "org_two_step_policy" ADD CONSTRAINT "org_two_step_policy_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_two_step_policy" ADD CONSTRAINT "org_two_step_policy_setter_same_org" FOREIGN KEY ("set_by_user_id","org_id") REFERENCES "public"."users"("id","org_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "person_recovery_codes" ADD CONSTRAINT "person_recovery_codes_totp_same_person" FOREIGN KEY ("totp_id","person_id") REFERENCES "public"."person_totp"("id","person_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "person_totp" ADD CONSTRAINT "person_totp_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "two_step_pending" ADD CONSTRAINT "two_step_pending_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "two_step_pending" ADD CONSTRAINT "two_step_pending_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "two_step_pending" ADD CONSTRAINT "two_step_pending_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "two_step_pending" ADD CONSTRAINT "two_step_pending_user_same_org" FOREIGN KEY ("user_id","org_id") REFERENCES "public"."users"("id","org_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "person_recovery_codes_totp_idx" ON "person_recovery_codes" USING btree ("totp_id");--> statement-breakpoint
CREATE UNIQUE INDEX "person_totp_one_live" ON "person_totp" USING btree ("person_id") WHERE "person_totp"."removed_at" IS NULL;--> statement-breakpoint
CREATE INDEX "two_step_pending_person_idx" ON "two_step_pending" USING btree ("person_id");--> statement-breakpoint
CREATE INDEX "two_step_pending_expires_idx" ON "two_step_pending" USING btree ("expires_at");--> statement-breakpoint
--> statement-breakpoint
-- Customers' second sign-in step (coordinator 29/12 item 4). Above: what drizzle generated from
-- schema.ts. Below: privileges, row-level security and functions. A draft on a branch: the ADR
-- (C2's proposal) is not accepted yet, so names and rules may still change.
-- * No runtime role has a table grant; row-level security is on with no policy. Only the
--   SECURITY DEFINER functions below, granted to levyrail_auth, read or write these tables.
-- * The scope comes from the credential: every function that acts for a signed-in person takes the
--   session id and finds the person, the user and the account through the live session row.
-- * The secret is sealed by the API (PII key); the database stores and returns it, and never
--   checks a code. The API computes the code's time step; the database only claims it: a step at
--   or below the row's last_step is refused, so a code works once, also across two API instances.
-- * Recovery codes: the API makes them and shows them once; here only their SHA-256 hashes, each
--   used once, only while its TOTP row is live.
-- * The pending sign-in: right after a first step, in its transaction, the API calls
--   two_step_hold. When the person has a live second step, the new session is revoked and a
--   pending row is made; only two_step_finish makes the session. Five tries per pending row; a
--   try with no step and no recovery hash is a wrong code, counted. A person is held for their own
--   second step only, never for an account's rule: holding a person who has none would lock them
--   out (they could not set one up without a session), and a hold keyed by the account would be
--   passed by a client switch. The account rule is read with two_step_required; how a person
--   without a second step is brought to set one up is the ADR's (C2).
-- * Tries are counted per person too: five wrong tries in fifteen minutes across all of the
--   person's pending rows end every pending sign-in of the person until the window passes.
-- * Not here yet (needs the ADR): audit events,
--   the erasure of these rows (erasure_apply), a fresh step to remove the app, and what a lost
--   phone means.
REVOKE ALL ON "person_totp" FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON "person_recovery_codes" FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON "org_two_step_policy" FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON "two_step_pending" FROM PUBLIC;
--> statement-breakpoint
ALTER TABLE "two_step_pending" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "person_totp" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "person_recovery_codes" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "org_two_step_policy" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
-- The live session's person, user and account, or no row (revoked, expired, deleted person,
-- locked account).
CREATE FUNCTION two_step_session(p_session uuid)
RETURNS TABLE (person_id uuid, user_id uuid, org_id uuid, role text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT s.person_id, s.user_id, s.org_id, u.role
    FROM public.sessions s
    JOIN public.users u ON u.id = s.user_id AND u.org_id = s.org_id
    JOIN public.people p ON p.id = s.person_id
   WHERE s.id = p_session AND s.revoked_at IS NULL AND s.expires_at > clock_timestamp()
     AND p.deleted_at IS NULL AND NOT public.org_locked(s.org_id)
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION two_step_session(uuid) FROM PUBLIC;
--> statement-breakpoint
-- Begin (or begin again) setting up the app: a new unconfirmed row. Refused while a confirmed one
-- is live (remove it first); an unconfirmed one is replaced.
CREATE FUNCTION two_step_begin(p_session uuid, p_sealed bytea, p_nonce bytea, p_kek_id text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  who record;
  new_id uuid;
BEGIN
  SELECT * INTO who FROM public.two_step_session(p_session);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'two_step: no live session' USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('two_step:' || who.person_id::text, 0));
  IF EXISTS (SELECT 1 FROM public.person_totp t
              WHERE t.person_id = who.person_id AND t.removed_at IS NULL AND t.confirmed_at IS NOT NULL) THEN
    RAISE EXCEPTION 'two_step: already set up' USING ERRCODE = 'unique_violation';
  END IF;
  UPDATE public.person_totp SET removed_at = clock_timestamp()
   WHERE person_id = who.person_id AND removed_at IS NULL AND confirmed_at IS NULL;
  INSERT INTO public.person_totp (id, person_id, secret_sealed, secret_nonce, kek_id)
  VALUES (gen_random_uuid(), who.person_id, p_sealed, p_nonce, p_kek_id)
  RETURNING id INTO new_id;
  RETURN new_id;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION two_step_begin(uuid, bytea, bytea, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION two_step_begin(uuid, bytea, bytea, text) TO levyrail_auth;
--> statement-breakpoint
-- Confirm the set-up with the first right code (its step, checked by the API) and store the hashes
-- of exactly ten recovery codes. False when the row is not this person's unconfirmed live row.
CREATE FUNCTION two_step_confirm(p_session uuid, p_totp uuid, p_step bigint, p_code_hashes text[])
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  who record;
BEGIN
  IF p_step IS NULL OR p_step <= 0 OR p_code_hashes IS NULL OR cardinality(p_code_hashes) <> 10
     OR array_position(p_code_hashes, NULL) IS NOT NULL
     OR (SELECT count(DISTINCT h) FROM unnest(p_code_hashes) h) <> 10 THEN
    RAISE EXCEPTION 'two_step_confirm: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT * INTO who FROM public.two_step_session(p_session);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'two_step: no live session' USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('two_step:' || who.person_id::text, 0));
  UPDATE public.person_totp
     SET confirmed_at = clock_timestamp(), last_step = p_step
   WHERE id = p_totp AND person_id = who.person_id AND removed_at IS NULL AND confirmed_at IS NULL;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  INSERT INTO public.person_recovery_codes (id, totp_id, person_id, code_hash)
  SELECT gen_random_uuid(), p_totp, who.person_id, h FROM unnest(p_code_hashes) h;
  RETURN true;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION two_step_confirm(uuid, uuid, bigint, text[]) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION two_step_confirm(uuid, uuid, bigint, text[]) TO levyrail_auth;
--> statement-breakpoint
-- The sealed secret of a person's confirmed live row, for the API to check a code; no row when the
-- person has none. Also the row being set up, for the confirming code: p_unconfirmed.
CREATE FUNCTION two_step_secret(p_person uuid, p_unconfirmed boolean DEFAULT false)
RETURNS TABLE (totp_id uuid, sealed bytea, nonce bytea, kek_id text, last_step bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT t.id, t.secret_sealed, t.secret_nonce, t.kek_id, t.last_step
    FROM public.person_totp t
   WHERE t.person_id = p_person AND t.removed_at IS NULL
     AND (t.confirmed_at IS NOT NULL) = NOT coalesce(p_unconfirmed, false)
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION two_step_secret(uuid, boolean) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION two_step_secret(uuid, boolean) TO levyrail_auth;
--> statement-breakpoint
-- Claim the time step of a right code: true once; false for a step at or below the last accepted
-- one, for a removed or unconfirmed row, or for another person's row.
CREATE FUNCTION two_step_claim(p_person uuid, p_totp uuid, p_step bigint)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF p_step IS NULL OR p_step <= 0 THEN
    RETURN false;
  END IF;
  UPDATE public.person_totp SET last_step = p_step
   WHERE id = p_totp AND person_id = p_person AND removed_at IS NULL
     AND confirmed_at IS NOT NULL AND last_step < p_step;
  RETURN FOUND;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION two_step_claim(uuid, uuid, bigint) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION two_step_claim(uuid, uuid, bigint) TO levyrail_auth;
--> statement-breakpoint
-- Use one recovery code (its hash): true once, only for the person's live confirmed row.
CREATE FUNCTION two_step_use_recovery(p_person uuid, p_code_hash text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  UPDATE public.person_recovery_codes c SET used_at = clock_timestamp()
    FROM public.person_totp t
   WHERE c.code_hash = p_code_hash AND c.person_id = p_person AND c.used_at IS NULL
     AND t.id = c.totp_id AND t.person_id = c.person_id
     AND t.removed_at IS NULL AND t.confirmed_at IS NOT NULL;
  RETURN FOUND;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION two_step_use_recovery(uuid, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION two_step_use_recovery(uuid, text) TO levyrail_auth;
--> statement-breakpoint
-- Remove the session person's live row (its recovery codes die with it). Refused while an account
-- the person belongs to requires the second step: the owner turns the rule off first.
CREATE FUNCTION two_step_remove(p_session uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  who record;
BEGIN
  SELECT * INTO who FROM public.two_step_session(p_session);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'two_step: no live session' USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('two_step:' || who.person_id::text, 0));
  IF EXISTS (SELECT 1 FROM public.users u JOIN public.org_two_step_policy p ON p.org_id = u.org_id
              WHERE u.person_id = who.person_id AND p.required) THEN
    RAISE EXCEPTION 'two_step: required by an account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE public.person_totp SET removed_at = clock_timestamp()
   WHERE person_id = who.person_id AND removed_at IS NULL;
  RETURN FOUND;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION two_step_remove(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION two_step_remove(uuid) TO levyrail_auth;
--> statement-breakpoint
-- An owner of the session's account turns the rule on or off. Turning it on needs the owner's own
-- confirmed live row, so the owner cannot lock themselves out.
CREATE FUNCTION two_step_set_required(p_session uuid, p_required boolean)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  who record;
BEGIN
  IF p_required IS NULL THEN
    RAISE EXCEPTION 'two_step_set_required: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT * INTO who FROM public.two_step_session(p_session);
  IF NOT FOUND OR who.role <> 'owner' THEN
    RAISE EXCEPTION 'two_step: owner only' USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('two_step:' || who.person_id::text, 0));
  IF p_required AND NOT EXISTS (
       SELECT 1 FROM public.person_totp t
        WHERE t.person_id = who.person_id AND t.removed_at IS NULL AND t.confirmed_at IS NOT NULL) THEN
    RAISE EXCEPTION 'two_step: set up your own second step first' USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO public.org_two_step_policy (org_id, required, set_by_user_id, set_at)
  VALUES (who.org_id, p_required, who.user_id, clock_timestamp())
  ON CONFLICT (org_id) DO UPDATE
    SET required = EXCLUDED.required, set_by_user_id = EXCLUDED.set_by_user_id, set_at = EXCLUDED.set_at;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION two_step_set_required(uuid, boolean) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION two_step_set_required(uuid, boolean) TO levyrail_auth;
--> statement-breakpoint
-- Whether a person must give the second step to sign in to an account.
CREATE FUNCTION two_step_required(p_org uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT coalesce((SELECT p.required FROM public.org_two_step_policy p WHERE p.org_id = p_org), false)
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION two_step_required(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION two_step_required(uuid) TO levyrail_auth;

--> statement-breakpoint
-- Right after a first step: hold the new session when its person has a live second step. The session is revoked and a pending row made (ten minutes); its id is
-- returned. Null: no second step is needed and the session stands.
CREATE FUNCTION two_step_hold(p_session uuid, p_pending_secret_hash text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  who record;
  t timestamptz := clock_timestamp();
  new_id uuid;
BEGIN
  IF p_pending_secret_hash IS NULL OR p_pending_secret_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'two_step_hold: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT * INTO who FROM public.two_step_session(p_session);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'two_step: no live session' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.person_totp x
                  WHERE x.person_id = who.person_id AND x.removed_at IS NULL AND x.confirmed_at IS NOT NULL) THEN
    RETURN NULL;
  END IF;
  UPDATE public.sessions SET revoked_at = t WHERE id = p_session AND revoked_at IS NULL;
  INSERT INTO public.two_step_pending (id, org_id, user_id, person_id, secret_hash, created_at, expires_at)
  VALUES (gen_random_uuid(), who.org_id, who.user_id, who.person_id, p_pending_secret_hash, t,
          t + interval '10 minutes')
  RETURNING id INTO new_id;
  RETURN new_id;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION two_step_hold(uuid, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION two_step_hold(uuid, text) TO levyrail_auth;
--> statement-breakpoint
-- The person of a live pending sign-in (right cookie, not done, not expired, tries left), for the
-- API to read the sealed secret with two_step_secret; no row otherwise.
CREATE FUNCTION two_step_pending_person(p_pending uuid, p_pending_secret_hash text)
RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT p.person_id FROM public.two_step_pending p
   WHERE p.id = p_pending AND p.secret_hash = p_pending_secret_hash AND p.done_at IS NULL
     AND p.expires_at > clock_timestamp() AND p.tries < 5
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION two_step_pending_person(uuid, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION two_step_pending_person(uuid, text) TO levyrail_auth;
--> statement-breakpoint
-- Finish a pending sign-in with the time step of a right code (checked by the API) or the hash of
-- a recovery code, never both. A step and a hash both null is a wrong code: the try is counted.
-- Returns the new session's id, or null (wrong, used, expired, out of tries, locked account,
-- deleted person); every null but an unknown or ended pending row counts one try.
CREATE FUNCTION two_step_finish(p_pending uuid, p_pending_secret_hash text, p_step bigint,
  p_recovery_hash text, p_session_secret_hash text, p_ip_hmac text, p_session_ttl interval)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  p record;
  t timestamptz := clock_timestamp();
  ok boolean := false;
  new_session uuid;
BEGIN
  IF p_step IS NOT NULL AND p_recovery_hash IS NOT NULL THEN
    RAISE EXCEPTION 'two_step_finish: a code or a recovery code, not both'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_session_ttl IS NULL OR p_session_ttl <= interval '0' OR p_session_ttl > interval '8 hours' THEN
    RAISE EXCEPTION 'two_step_finish: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT * INTO p FROM public.two_step_pending x
   WHERE x.id = p_pending AND x.secret_hash = p_pending_secret_hash
   FOR UPDATE;
  IF NOT FOUND OR p.done_at IS NOT NULL OR p.expires_at <= t OR p.tries >= 5 THEN
    RETURN NULL;
  END IF;
  -- Tries per person, not per pending row: five wrong tries in the last fifteen minutes across all
  -- the person's pending rows (as the owner's code, ADR-005 §18), so a new first step does not
  -- buy five more guesses. A right code is refused too while the count is full; nothing counts.
  PERFORM pg_advisory_xact_lock(hashtextextended('two_step:' || p.person_id::text, 0));
  IF (SELECT coalesce(sum(x.tries), 0) FROM public.two_step_pending x
       WHERE x.person_id = p.person_id AND x.created_at > t - interval '15 minutes') >= 5 THEN
    RETURN NULL;
  END IF;
  IF NOT public.org_locked(p.org_id)
     AND NOT EXISTS (SELECT 1 FROM public.people x WHERE x.id = p.person_id AND x.deleted_at IS NOT NULL) THEN
    IF p_step IS NOT NULL THEN
      ok := public.two_step_claim(p.person_id,
              (SELECT x.id FROM public.person_totp x
                WHERE x.person_id = p.person_id AND x.removed_at IS NULL AND x.confirmed_at IS NOT NULL),
              p_step);
    ELSIF p_recovery_hash IS NOT NULL THEN
      ok := public.two_step_use_recovery(p.person_id, p_recovery_hash);
    END IF;
  END IF;
  IF NOT coalesce(ok, false) THEN
    UPDATE public.two_step_pending SET tries = tries + 1 WHERE id = p.id;
    RETURN NULL;
  END IF;
  new_session := gen_random_uuid();
  INSERT INTO public.sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
    VALUES (new_session, p.org_id, p.user_id, p.person_id, p_session_secret_hash, p_ip_hmac, t, t + p_session_ttl);
  UPDATE public.two_step_pending SET done_at = t, session_id = new_session WHERE id = p.id;
  RETURN new_session;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION two_step_finish(uuid, text, bigint, text, text, text, interval) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION two_step_finish(uuid, text, bigint, text, text, text, interval) TO levyrail_auth;
