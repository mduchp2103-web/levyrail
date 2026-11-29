-- LEV-006, need-migration issue #191 slice A1a (ADR-005 §2.1, §2.2, §2.8): people, the link from
-- a user to its person, and magic-link tokens with their two functions.
-- `people` and `magic_link_tokens` have no org_id: an address is global. No runtime role has a
-- grant on either table; tokens are reached only through the SECURITY DEFINER functions below
-- (search_path with pg_temp last, tables schema-qualified: issue #208).
-- ADR-005a: the sign-in functions are executable by `levyrail_auth` only, a second group role for
-- the API's auth routes. `levyrail_app` (every tenant route) cannot mint or consume a sign-in
-- link, and `levyrail_auth` has no grant on any table.
DO $$
BEGIN
  CREATE ROLE levyrail_auth NOLOGIN NOSUPERUSER NOBYPASSRLS;
EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
END
$$;
--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO levyrail_auth;
--> statement-breakpoint
CREATE TABLE "magic_link_tokens" (
	"id" uuid PRIMARY KEY NOT NULL,
	"email" text NOT NULL,
	"token_hash" text NOT NULL,
	"ip_hmac" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	CONSTRAINT "magic_link_tokens_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "magic_link_tokens_email_format" CHECK ("magic_link_tokens"."email" = lower(btrim("magic_link_tokens"."email")) AND octet_length("magic_link_tokens"."email") BETWEEN 3 AND 254 AND "magic_link_tokens"."email" ~ '^[^@[:space:]]+@[^@[:space:]]+$' AND "magic_link_tokens"."email" !~ '[[:cntrl:]\u0085\u00A0\u1680\u180E\u2000-\u200F\u2028-\u202F\u205F\u2060\u3000\uFEFF]'),
	CONSTRAINT "magic_link_tokens_token_hash_sha256" CHECK ("magic_link_tokens"."token_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "magic_link_tokens_ip_hmac_sha256" CHECK ("magic_link_tokens"."ip_hmac" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "magic_link_tokens_times" CHECK ("magic_link_tokens"."expires_at" > "magic_link_tokens"."created_at" AND "magic_link_tokens"."expires_at" <= "magic_link_tokens"."created_at" + interval '1 hour' AND ("magic_link_tokens"."consumed_at" IS NULL OR "magic_link_tokens"."consumed_at" >= "magic_link_tokens"."created_at"))
);
--> statement-breakpoint
CREATE TABLE "people" (
	"id" uuid PRIMARY KEY NOT NULL,
	"email" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_sign_in_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "people_email_unique" UNIQUE("email"),
	CONSTRAINT "people_email_format" CHECK ("people"."email" = lower(btrim("people"."email")) AND octet_length("people"."email") BETWEEN 3 AND 254 AND "people"."email" ~ '^[^@[:space:]]+@[^@[:space:]]+$' AND "people"."email" !~ '[[:cntrl:]\u0085\u00A0\u1680\u180E\u2000-\u200F\u2028-\u202F\u205F\u2060\u3000\uFEFF]')
);
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "person_id" uuid;--> statement-breakpoint
CREATE INDEX "magic_link_tokens_email_idx" ON "magic_link_tokens" USING btree ("email","created_at");--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_person_id_org_id_key" UNIQUE("person_id","org_id");
--> statement-breakpoint
REVOKE ALL ON "people", "magic_link_tokens" FROM PUBLIC;
--> statement-breakpoint
-- No policy: with row-level security on and no grant, nothing reaches these rows except the
-- owner's functions. worker_heartbeats (0025) gets the same (C4 review of #211, note 1).
ALTER TABLE "people" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "magic_link_tokens" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "worker_heartbeats" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TRIGGER people_no_truncate BEFORE TRUNCATE ON "people"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
-- users.person_id says "this user is that person": whoever sets it decides who signs in as the
-- user. The runtime role may insert users (approvers created through the API) but may not attach
-- a person; only the owner's functions do (account provisioning, a later slice). INVOKER on
-- purpose: inside those functions current_user is the owner.
CREATE FUNCTION guard_users_person() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.person_id IS NOT NULL
     AND current_user IS DISTINCT FROM (SELECT pg_catalog.pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID)
     AND (SELECT r.rolsuper FROM pg_catalog.pg_roles r WHERE r.rolname = current_user) IS NOT TRUE THEN
    RAISE EXCEPTION 'users: person_id is set only by account provisioning'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER users_person_guard BEFORE INSERT ON "users"
  FOR EACH ROW EXECUTE FUNCTION guard_users_person();
--> statement-breakpoint
-- create_magic_link: stores one token for an address unless the address is over its limits
-- (ADR-005 §2.1 step 4, §2.5): `p_max_live` unconsumed, unexpired tokens; 3 created in the last
-- hour; 10 in the last 24 hours. Returns false then, and the caller answers exactly as for true.
-- It never looks at `people`: the answer cannot depend on whether the address has an account.
-- * A per-address advisory lock makes the counts exact under concurrent requests. The wait for
--   it is bounded (about 2 s, then SQLSTATE 55P03 `magic_link_busy`): advisory locks can be taken
--   by any role, so a session holding one must not hang sign-in or pin pool connections.
-- * Only READ COMMITTED callers: under REPEATABLE READ or SERIALIZABLE the counts would be read
--   from a snapshot taken before the lock and miss tokens committed since (the pattern "lock
--   without write under REPEATABLE READ", docs/escapes.md). Other levels are refused.
-- * Times come from the database clock, read after the lock; the lifetime is at most one hour.
CREATE FUNCTION create_magic_link(p_email text, p_token_hash text, p_ip_hmac text, p_ttl interval, p_max_live integer)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  t timestamptz;
  live integer;
  last_hour integer;
  last_day integer;
  tries integer := 0;
BEGIN
  IF p_email IS NULL OR p_token_hash IS NULL OR p_ip_hmac IS NULL OR p_ttl IS NULL OR p_max_live IS NULL
     OR p_max_live < 1 OR p_ttl <= interval '0' OR p_ttl > interval '1 hour' THEN
    RAISE EXCEPTION 'create_magic_link: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF current_setting('transaction_isolation') IS DISTINCT FROM 'read committed' THEN
    RAISE EXCEPTION 'create_magic_link: call it in a READ COMMITTED transaction'
      USING ERRCODE = 'feature_not_supported';
  END IF;
  WHILE NOT pg_try_advisory_xact_lock(hashtextextended('magic_link:' || p_email, 0)) LOOP
    tries := tries + 1;
    IF tries > 40 THEN
      RAISE EXCEPTION 'magic_link_busy' USING ERRCODE = 'lock_not_available';
    END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  t := clock_timestamp();
  SELECT count(*) FILTER (WHERE m.consumed_at IS NULL AND m.expires_at > t),
         count(*) FILTER (WHERE m.created_at > t - interval '1 hour'),
         count(*)
    INTO live, last_hour, last_day
    FROM public.magic_link_tokens m
    WHERE m.email = p_email AND m.created_at > t - interval '24 hours';
  IF live >= p_max_live OR last_hour >= 3 OR last_day >= 10 THEN
    RETURN false;
  END IF;
  INSERT INTO public.magic_link_tokens (id, email, token_hash, ip_hmac, created_at, expires_at)
    VALUES (gen_random_uuid(), p_email, p_token_hash, p_ip_hmac, t, t + p_ttl);
  RETURN true;
END
$$;
--> statement-breakpoint
-- consume_magic_link: the single statement of ADR-005 §2.1. A token works once, also under
-- concurrent calls: exactly one UPDATE sees consumed_at IS NULL. Unknown, expired and used
-- tokens all return no row.
CREATE FUNCTION consume_magic_link(p_token_hash text) RETURNS TABLE(email text)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  UPDATE public.magic_link_tokens m SET consumed_at = clock_timestamp()
  WHERE m.token_hash = p_token_hash AND m.consumed_at IS NULL AND m.expires_at > clock_timestamp()
  RETURNING m.email
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION create_magic_link(text, text, text, interval, integer), consume_magic_link(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION create_magic_link(text, text, text, interval, integer), consume_magic_link(text) TO levyrail_auth;
