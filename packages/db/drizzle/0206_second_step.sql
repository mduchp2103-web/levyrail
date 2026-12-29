CREATE TABLE "person_recovery_codes" (
	"person_id" uuid NOT NULL,
	"n" smallint NOT NULL,
	"code_sealed" "bytea" NOT NULL,
	"key_id" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	CONSTRAINT "person_recovery_codes_person_id_n_pk" PRIMARY KEY("person_id","n"),
	CONSTRAINT "person_recovery_codes_n" CHECK ("person_recovery_codes"."n" BETWEEN 1 AND 10),
	CONSTRAINT "person_recovery_codes_sealed" CHECK (octet_length("person_recovery_codes"."code_sealed") BETWEEN 30 AND 200 AND "person_recovery_codes"."key_id" ~ '^[a-z0-9_-]{1,32}$'),
	CONSTRAINT "person_recovery_codes_used" CHECK ("person_recovery_codes"."used_at" IS NULL OR "person_recovery_codes"."used_at" >= "person_recovery_codes"."created_at")
);
--> statement-breakpoint
CREATE TABLE "person_second_steps" (
	"person_id" uuid PRIMARY KEY NOT NULL,
	"secret_sealed" "bytea",
	"secret_key_id" text,
	"enabled_at" timestamp with time zone,
	"last_step" bigint DEFAULT 0 NOT NULL,
	"pending_sealed" "bytea",
	"pending_key_id" text,
	"pending_at" timestamp with time zone,
	CONSTRAINT "person_second_steps_active" CHECK (("person_second_steps"."secret_sealed" IS NULL) = ("person_second_steps"."secret_key_id" IS NULL) AND ("person_second_steps"."secret_sealed" IS NULL) = ("person_second_steps"."enabled_at" IS NULL) AND ("person_second_steps"."secret_sealed" IS NULL OR octet_length("person_second_steps"."secret_sealed") BETWEEN 40 AND 200)),
	CONSTRAINT "person_second_steps_pending" CHECK (("person_second_steps"."pending_sealed" IS NULL) = ("person_second_steps"."pending_key_id" IS NULL) AND ("person_second_steps"."pending_sealed" IS NULL) = ("person_second_steps"."pending_at" IS NULL) AND ("person_second_steps"."pending_sealed" IS NULL OR octet_length("person_second_steps"."pending_sealed") BETWEEN 40 AND 200)),
	CONSTRAINT "person_second_steps_key_ids" CHECK (("person_second_steps"."secret_key_id" IS NULL OR "person_second_steps"."secret_key_id" ~ '^[a-z0-9_-]{1,32}$') AND ("person_second_steps"."pending_key_id" IS NULL OR "person_second_steps"."pending_key_id" ~ '^[a-z0-9_-]{1,32}$')),
	CONSTRAINT "person_second_steps_last_step" CHECK ("person_second_steps"."last_step" >= 0)
);
--> statement-breakpoint
CREATE TABLE "second_step_mails" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"person_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"sent_at" timestamp with time zone,
	CONSTRAINT "second_step_mails_kind_known" CHECK ("second_step_mails"."kind" IN ('two_step_enabled', 'two_step_disabled', 'two_step_replaced', 'two_step_reset', 'recovery_codes_replaced', 'recovery_code_used', 'second_step_cap_reached'))
);
--> statement-breakpoint
CREATE TABLE "second_step_tickets" (
	"id" uuid PRIMARY KEY NOT NULL,
	"ticket_hash" text NOT NULL,
	"browser_hash" text NOT NULL,
	"person_id" uuid NOT NULL,
	"org_id" uuid NOT NULL,
	"purpose" text NOT NULL,
	"pending_provider" text,
	"pending_subject" text,
	"created_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"tries" smallint DEFAULT 0 NOT NULL,
	"counted_kind" text,
	"consumed_at" timestamp with time zone,
	CONSTRAINT "second_step_tickets_ticket_hash_unique" UNIQUE("ticket_hash"),
	CONSTRAINT "second_step_tickets_ticket_hash_sha256" CHECK ("second_step_tickets"."ticket_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "second_step_tickets_browser_hash_sha256" CHECK ("second_step_tickets"."browser_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "second_step_tickets_purpose" CHECK ("second_step_tickets"."purpose" IN ('verify', 'setup')),
	CONSTRAINT "second_step_tickets_identity" CHECK (("second_step_tickets"."pending_provider" IS NULL) = ("second_step_tickets"."pending_subject" IS NULL)),
	CONSTRAINT "second_step_tickets_times" CHECK ("second_step_tickets"."expires_at" > "second_step_tickets"."created_at" AND "second_step_tickets"."expires_at" <= "second_step_tickets"."created_at" + interval '15 minutes' AND ("second_step_tickets"."consumed_at" IS NULL OR "second_step_tickets"."consumed_at" >= "second_step_tickets"."created_at")),
	CONSTRAINT "second_step_tickets_tries" CHECK ("second_step_tickets"."tries" BETWEEN 0 AND 5),
	CONSTRAINT "second_step_tickets_counted_kind" CHECK ("second_step_tickets"."counted_kind" IS NULL OR "second_step_tickets"."counted_kind" IN ('app', 'recovery'))
);
--> statement-breakpoint
ALTER TABLE "auth_events" DROP CONSTRAINT "auth_events_kind_known";--> statement-breakpoint
ALTER TABLE "auth_events" DROP CONSTRAINT "auth_events_kind_refs";--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "require_two_step" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "second_step_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "signed_in_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "second_step_via" text;--> statement-breakpoint
ALTER TABLE "person_recovery_codes" ADD CONSTRAINT "person_recovery_codes_person_id_person_second_steps_person_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."person_second_steps"("person_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "person_second_steps" ADD CONSTRAINT "person_second_steps_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "second_step_mails" ADD CONSTRAINT "second_step_mails_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."people"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "second_step_tickets" ADD CONSTRAINT "second_step_tickets_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "second_step_tickets" ADD CONSTRAINT "second_step_tickets_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "second_step_tickets" ADD CONSTRAINT "second_step_tickets_user_of_org" FOREIGN KEY ("person_id","org_id") REFERENCES "public"."users"("person_id","org_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "second_step_mails_unsent_idx" ON "second_step_mails" USING btree ("created_at") WHERE "second_step_mails"."sent_at" IS NULL;--> statement-breakpoint
CREATE INDEX "second_step_tickets_person_idx" ON "second_step_tickets" USING btree ("person_id");--> statement-breakpoint
CREATE INDEX "second_step_tickets_created_idx" ON "second_step_tickets" USING btree ("created_at");--> statement-breakpoint
ALTER TABLE "auth_events" ADD CONSTRAINT "auth_events_kind_known" CHECK ("auth_events"."kind" IN ('account_created', 'signed_in', 'signed_out', 'api_key_created', 'api_key_revoked', 'account_locked', 'account_unlocked', 'receipt_published', 'receipt_withdrawn', 'client_added', 'session_client_switched', 'user_linked', 'two_step_enabled', 'two_step_disabled', 'two_step_replaced', 'two_step_reset', 'recovery_codes_replaced', 'recovery_code_used', 'two_step_required_set', 'sessions_revoked', 'second_step_cap_reached'));--> statement-breakpoint
ALTER TABLE "auth_events" ADD CONSTRAINT "auth_events_kind_refs" CHECK (("auth_events"."kind" NOT IN ('signed_in', 'signed_out', 'client_added', 'session_client_switched', 'user_linked', 'two_step_enabled', 'two_step_disabled', 'two_step_replaced', 'two_step_reset', 'recovery_codes_replaced', 'recovery_code_used', 'two_step_required_set', 'sessions_revoked', 'second_step_cap_reached') OR "auth_events"."user_id" IS NOT NULL) AND ("auth_events"."kind" NOT IN ('api_key_created', 'api_key_revoked') OR "auth_events"."api_key_id" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "organizations" ADD CONSTRAINT "organizations_two_step_on_account" CHECK ("organizations"."require_two_step" = false OR "organizations"."kind" = 'platform');--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_second_step" CHECK (("sessions"."second_step_at" IS NULL) = ("sessions"."second_step_via" IS NULL) AND ("sessions"."second_step_via" IS NULL OR "sessions"."second_step_via" IN ('app', 'recovery')));--> statement-breakpoint
-- ADR-041 §3 at dc92b79e (proposed, NOT accepted; this branch stays unmerged until it is). Above: what drizzle
-- generated from schema.ts. Below: row-level security, the functions of the auth role, and the
-- sign-in that stops before a session for a person with a second step.
--
-- The rules every function below keeps:
-- * No session exists between the steps. sign_in_core (the body of sign_in_with_magic_link, which
--   keeps its signature and result) returns a ticket instead of a session for a person with the
--   step on (or required and not set); the old signature, called by an older release, gets no row
--   and so no session (§5 test 22).
-- * The person's row lock in `people` is taken by every change and by every sign-in of an existing
--   person, and the state is read after it (§2.6).
-- * Every code is counted before it is compared (call (a): its own transaction), and claimed in
--   the function that acts on it (call (b)): a step only within one of the database's own step,
--   and above last_step; a recovery code once (§2.4 points 5, 10).
-- * Counters (fixed windows of rate_limit_buckets, §2.3, §2.4 point 7): app codes at sign-in
--   `second_step:<person>` 5 in 15 minutes and 20 a day; tries in a session (setup, disable,
--   recovery codes, the account rule) `second_step_session:<person>` 5 in 15 minutes and 20 a day;
--   the pending secret's code `second_step_confirm:<person>` 5 in 15 minutes. A recovery code at
--   sign-in counts only on its ticket (5), never in the app bucket (§2.4 point 9). A dead, spent or
--   foreign ticket counts for nobody.
-- * `sessions.signed_in_at` is the time of the sign-in a session descends from; the client switch
--   copies it (and the second step), so a switch never makes an old sign-in look fresh. A null
--   (a session made before this migration) counts as too old, and a switch copies the null.
-- * confirm, disable and an operator reset end every live ticket of the person.
-- * The person comes from the ticket, the session or the first step, never from an argument.
REVOKE ALL ON "person_second_steps", "person_recovery_codes", "second_step_tickets", "second_step_mails" FROM PUBLIC;
--> statement-breakpoint
ALTER TABLE "person_second_steps" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "person_recovery_codes" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "second_step_tickets" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
-- §2.3: the mails owed to a person (person id and kind; no address, no code). No policy, no grant:
-- two_step_event writes them, the mail worker's function (a later ticket) reads them.
ALTER TABLE "second_step_mails" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE FUNCTION two_step_db_step() RETURNS bigint
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT floor(extract(epoch FROM clock_timestamp()) / 30)::bigint
$$;
--> statement-breakpoint
-- §2.7: any user of the person in a client org whose account requires the step.
CREATE FUNCTION two_step_required_for(p_person uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.users u
      JOIN public.organizations c ON c.id = u.org_id
      JOIN public.organizations a ON a.id = c.parent_org_id
     WHERE u.person_id = p_person AND a.kind = 'platform' AND a.require_two_step)
$$;
--> statement-breakpoint
-- One event per org the person has a user in (§3), and for the kinds the person is told of by
-- mail (§2.3) one mail row, all in the caller's transaction. The account rule and the revoked
-- sessions are not mailed.
CREATE FUNCTION two_step_event(p_person uuid, p_kind text, p_at timestamptz) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  INSERT INTO public.auth_events (id, org_id, kind, user_id, occurred_at)
  SELECT gen_random_uuid(), u.org_id, p_kind, u.id, p_at FROM public.users u WHERE u.person_id = p_person;
  INSERT INTO public.second_step_mails (person_id, kind, created_at)
  SELECT p_person, p_kind, p_at
   WHERE p_kind IN ('two_step_enabled', 'two_step_disabled', 'two_step_replaced', 'two_step_reset',
                    'recovery_codes_replaced', 'recovery_code_used', 'second_step_cap_reached');
$$;
--> statement-breakpoint
-- Revokes every live session of the person except p_keep (null: all); writes sessions_revoked.
CREATE FUNCTION two_step_revoke_sessions(p_person uuid, p_keep uuid, p_at timestamptz) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE n integer;
BEGIN
  UPDATE public.sessions s SET revoked_at = greatest(p_at, s.created_at)
   WHERE s.person_id = p_person AND s.revoked_at IS NULL AND s.expires_at > p_at
     AND s.id IS DISTINCT FROM p_keep;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n > 0 THEN
    PERFORM public.two_step_event(p_person, 'sessions_revoked', p_at);
  END IF;
  RETURN n;
END
$$;
--> statement-breakpoint
-- The claim of a code already compared by the API, under the caller's person lock: an app step
-- within one of the database's step and above last_step, or an unused recovery code. Returns
-- 'app', 'recovery' or null (nothing claimed).
CREATE FUNCTION two_step_claim(p_person uuid, p_step bigint, p_recovery_n integer, p_at timestamptz)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE d bigint := public.two_step_db_step();
BEGIN
  IF (p_step IS NULL) = (p_recovery_n IS NULL) THEN
    RETURN NULL;
  END IF;
  IF p_step IS NOT NULL THEN
    IF p_step NOT BETWEEN d - 1 AND d + 1 THEN
      RETURN NULL;
    END IF;
    UPDATE public.person_second_steps x SET last_step = p_step
     WHERE x.person_id = p_person AND x.secret_sealed IS NOT NULL AND x.last_step < p_step;
    RETURN CASE WHEN FOUND THEN 'app' END;
  END IF;
  UPDATE public.person_recovery_codes r SET used_at = p_at
   WHERE r.person_id = p_person AND r.n = p_recovery_n AND r.used_at IS NULL;
  IF FOUND THEN
    PERFORM public.two_step_event(p_person, 'recovery_code_used', p_at);
    RETURN 'recovery';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
-- Links the OAuth identity a ticket carried (ADR-011 §2.3), as the first step did before: LRS03 on a
-- conflict, which rolls back everything.
CREATE FUNCTION two_step_link_identity(p_person uuid, p_provider text, p_subject text, p_at timestamptz)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE v_linked uuid;
BEGIN
  IF p_provider IS NULL THEN
    RETURN;
  END IF;
  BEGIN
    INSERT INTO public.user_identities (id, person_id, provider, subject, created_at, last_used_at)
      VALUES (gen_random_uuid(), p_person, p_provider, p_subject, p_at, p_at)
      ON CONFLICT (provider, subject) DO NOTHING;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'identity_conflict: the person has another identity of this provider'
      USING ERRCODE = 'LRS03';
  END;
  SELECT i.person_id INTO v_linked FROM public.user_identities i
    WHERE i.provider = p_provider AND i.subject = p_subject;
  IF v_linked IS DISTINCT FROM p_person THEN
    RAISE EXCEPTION 'identity_conflict: the identity belongs to another person' USING ERRCODE = 'LRS03';
  END IF;
END
$$;
--> statement-breakpoint
-- Counts one try in the person's class p_class: 'ok', 'throttled' (sixth in 15 minutes) or
-- 'spent' (21st of the day; no daily cap for the confirm class). Fixed windows, ADR-005 §2.5.
-- The first try of a person's UTC day (the day window is 86400 s from the epoch, so a UTC day)
-- whose day count is over 20 writes second_step_cap_reached with its mail (§2.4 point 7, §3),
-- whatever the 15-minute window answers (a burst in one window is throttled, yet spends the day):
-- once per person, org and day, across the sign-in and the session classes. Both callers return
-- the status and commit, so the event commits with the refusal. The two classes count in different
-- bucket rows, so a transaction-scoped advisory lock per person, held to commit, orders two
-- parallel tries of one person; the second sees the first's mail row.
CREATE FUNCTION two_step_count(p_class text, p_person uuid, p_at timestamptz) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE q integer; dd integer; r text;
BEGIN
  INSERT INTO public.rate_limit_buckets AS b (bucket, window_seconds, window_start, count)
    VALUES (p_class || ':' || p_person, 900,
            to_timestamp(floor(extract(epoch FROM p_at) / 900) * 900), 1)
    ON CONFLICT (bucket, window_seconds, window_start)
      DO UPDATE SET count = CASE WHEN b.count < 2147483647 THEN b.count + 1 ELSE b.count END
    RETURNING b.count INTO q;
  INSERT INTO public.rate_limit_buckets AS b (bucket, window_seconds, window_start, count)
    VALUES (p_class || ':' || p_person, 86400,
            to_timestamp(floor(extract(epoch FROM p_at) / 86400) * 86400), 1)
    ON CONFLICT (bucket, window_seconds, window_start)
      DO UPDATE SET count = CASE WHEN b.count < 2147483647 THEN b.count + 1 ELSE b.count END
    RETURNING b.count INTO dd;
  r := CASE WHEN q > 5 THEN 'throttled' WHEN dd > 20 AND p_class <> 'second_step_confirm' THEN 'spent'
            ELSE 'ok' END;
  IF dd > 20 AND p_class <> 'second_step_confirm' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('second_step_cap:' || p_person::text, 0));
    IF NOT EXISTS (
         SELECT 1 FROM public.second_step_mails m
          WHERE m.person_id = p_person AND m.kind = 'second_step_cap_reached'
            AND m.created_at >= date_trunc('day', p_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') THEN
      PERFORM public.two_step_event(p_person, 'second_step_cap_reached', p_at);
    END IF;
  END IF;
  RETURN r;
END
$$;
--> statement-breakpoint
CREATE FUNCTION sign_in_core(
  p_token_hash text,
  p_session_secret_hash text,
  p_ip_hmac text,
  p_session_ttl interval,
  p_signups_per_ip_day integer,
  p_budget_limit_micros numeric,
  p_budget_currency text,
  p_binding_hash text DEFAULT NULL,
  p_ticket_hash text DEFAULT NULL,
  p_browser_hash text DEFAULT NULL
) RETURNS TABLE(session_id uuid, org_id uuid, user_id uuid, person_id uuid, created boolean,
                expires_at timestamptz, second_step text, ticket_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  v_email text;
  v_person uuid;
  v_deleted timestamptz;
  v_user uuid;
  v_org uuid;
  v_account uuid;
  v_created boolean := false;
  v_session uuid := gen_random_uuid();
  v_local text;
  v_allowed boolean;
  v_idp text;
  v_subject text;
  v_known uuid;
  v_linked uuid;
  t timestamptz;
  v_held text;
  v_ticket uuid;
  -- The default policy of ADR-005 §2.2, and its RFC 8785 form (keys sorted) for the hash.
  c_policy CONSTANT jsonb := '{"schema":"levyrail.policy.v1","default":"REQUIRE_APPROVAL","rules":[]}';
  c_policy_jcs CONSTANT text := '{"default":"REQUIRE_APPROVAL","rules":[],"schema":"levyrail.policy.v1"}';
BEGIN
  IF (p_token_hash ~ '^[0-9a-f]{64}$' AND p_session_secret_hash ~ '^[0-9a-f]{64}$'
      AND p_ip_hmac ~ '^[0-9a-f]{64}$'
      AND p_session_ttl > interval '0' AND p_session_ttl <= interval '8 hours'
      AND p_signups_per_ip_day BETWEEN 0 AND 100000
      AND p_budget_limit_micros >= 0 AND p_budget_limit_micros = trunc(p_budget_limit_micros)
      AND p_budget_limit_micros <= 9223372036854775807
      AND p_budget_currency ~ '^[A-Z]{3}$'
      AND (p_binding_hash IS NULL OR p_binding_hash ~ '^[0-9a-f]{64}$')
      AND ((p_ticket_hash IS NULL AND p_browser_hash IS NULL)
        OR (p_ticket_hash ~ '^[0-9a-f]{64}$' AND p_browser_hash ~ '^[0-9a-f]{64}$'))) IS NOT TRUE THEN
    RAISE EXCEPTION 'sign_in_with_magic_link: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'sign_in_with_magic_link: run it in READ COMMITTED'
      USING ERRCODE = 'feature_not_supported';
  END IF;

  -- A token works once, also under concurrent calls (the statement of consume_magic_link).
  -- 0072 (ADR-011 §2.2): a token that carries a provider identity is found only by the browser of
  -- its callback. The comparison is part of this statement, so a call without the binding, or
  -- with another one, finds no row: nothing is consumed and nothing below runs.
  UPDATE public.magic_link_tokens m SET consumed_at = clock_timestamp()
    WHERE m.token_hash = p_token_hash AND m.consumed_at IS NULL AND m.expires_at > clock_timestamp()
      AND (m.identity_provider IS NULL OR m.binding_hash = p_binding_hash)
    RETURNING m.email, m.identity_provider, m.identity_subject INTO v_email, v_idp, v_subject;
  IF v_email IS NULL THEN
    RETURN;
  END IF;

  -- 0072 (ADR-011 §2.3 rule 1): a known identity is that person; the address the provider sent
  -- this time is not looked at.
  IF v_idp IS NOT NULL THEN
    -- ADR-041: only read here; its use is written with the session, never before a second step.
    SELECT i.person_id INTO v_known FROM public.user_identities i
      WHERE i.provider = v_idp AND i.subject = v_subject;
  END IF;

  -- New address or known person. Two first sign-ins of one address at once: the second waits on
  -- the unique address here and then finds the person the first committed.
  IF v_known IS NULL THEN
    INSERT INTO public.people (id, email) VALUES (gen_random_uuid(), v_email)
      ON CONFLICT (email) DO NOTHING
      RETURNING id INTO v_person;
  END IF;

  IF v_person IS NOT NULL THEN
    v_created := true;
    IF p_signups_per_ip_day = 0 THEN
      v_allowed := false;
    ELSE
      INSERT INTO public.rate_limit_buckets AS b (bucket, window_seconds, window_start, count)
        VALUES ('signup:' || p_ip_hmac, 86400,
                to_timestamp(floor(extract(epoch FROM clock_timestamp()) / 86400) * 86400), 1)
        ON CONFLICT (bucket, window_seconds, window_start)
          DO UPDATE SET count = CASE WHEN b.count < 2147483647 THEN b.count + 1 ELSE b.count END
        RETURNING b.count <= p_signups_per_ip_day INTO v_allowed;
    END IF;
    IF v_allowed IS NOT TRUE THEN
      RAISE EXCEPTION 'signup_throttled: too many new accounts from this address today'
        USING ERRCODE = 'LRS01';
    END IF;
    v_local := left(split_part(v_email, '@', 1), 100);
    v_account := gen_random_uuid();
    v_org := gen_random_uuid();
    v_user := gen_random_uuid();
    -- ADR-017 §2.5: the account's holder is the person it is made for.
    INSERT INTO public.organizations (id, kind, parent_org_id, name, holder_person_id)
      VALUES (v_account, 'platform', NULL, v_local || '''s account', v_person);
    INSERT INTO public.organizations (id, kind, parent_org_id, name)
      VALUES (v_org, 'seller', v_account, 'Sample workspace');
    INSERT INTO public.users (id, org_id, display_name, person_id)
      VALUES (v_user, v_org, v_local, v_person);
    INSERT INTO public.budgets (id, org_id, currency, limit_micros, period)
      VALUES (gen_random_uuid(), v_org, p_budget_currency, p_budget_limit_micros, 'month');
    -- (A login role that is a member of both levyrail_auth and levyrail_app is refused here by
    -- check_policy_own_org, with the row-level-security error: ADR-005a §2.4 forbids that role.)
    INSERT INTO public.policies (id, org_id, document, document_hash, created_by_user_id)
      VALUES (gen_random_uuid(), v_org, c_policy,
              encode(sha256(convert_to(c_policy_jcs, 'UTF8')), 'hex'), v_user);
    INSERT INTO public.action_agents (id, org_id, name)
      VALUES (gen_random_uuid(), v_org, 'sample-agent');
    INSERT INTO public.auth_events (id, org_id, kind, user_id, occurred_at)
      VALUES (gen_random_uuid(), v_org, 'account_created', v_user, clock_timestamp());
  ELSE
    IF v_known IS NOT NULL THEN
      SELECT p.id, p.deleted_at INTO v_person, v_deleted FROM public.people p WHERE p.id = v_known;
    ELSE
      SELECT p.id, p.deleted_at INTO v_person, v_deleted FROM public.people p WHERE p.email = v_email;
    END IF;
    IF v_person IS NULL OR v_deleted IS NOT NULL THEN
      RETURN;
    END IF;
    -- In the beta a person has exactly one user (ADR-005 §2.2); the oldest if there were more.
    SELECT u.id, u.org_id INTO v_user, v_org FROM public.users u
      WHERE u.person_id = v_person ORDER BY u.created_at, u.id LIMIT 1;
    IF v_user IS NULL THEN
      RAISE EXCEPTION 'sign_in_with_magic_link: the person has no user'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    -- 0043 (ADR-005 §2.1, §2.4): a locked account gets no session. Raised before anything is
    -- created; the exception rolls the statement back, so the token is NOT consumed (as LRS01).
    IF public.org_locked(v_org) THEN
      RAISE EXCEPTION 'account_locked: the account is locked' USING ERRCODE = 'LRS02';
    END IF;
    -- ADR-041 §2.4 point 3, §2.6: the person's row lock (taken by confirm, disable, reset and the
    -- client switch too), then the person's state read under it. A person with the step on, or
    -- in an account that requires it and with none, gets no session, no linked identity, no
    -- signed_in and no last sign-in here: only a ticket, if the caller asked for one.
    PERFORM 1 FROM public.people p WHERE p.id = v_person FOR NO KEY UPDATE;
    -- Read the person again under the lock: an erasure that held it before us has marked or
    -- removed the person, and a sign-in that waited for it gets nothing (as for a deleted one).
    v_deleted := NULL;
    SELECT p.deleted_at INTO v_deleted FROM public.people p WHERE p.id = v_person;
    IF NOT FOUND OR v_deleted IS NOT NULL THEN
      RETURN;
    END IF;
    IF EXISTS (SELECT 1 FROM public.person_second_steps x
                WHERE x.person_id = v_person AND x.secret_sealed IS NOT NULL) THEN
      v_held := 'required';
    ELSIF public.two_step_required_for(v_person) THEN
      v_held := 'setup';
    END IF;
    IF v_held IS NOT NULL THEN
      IF p_ticket_hash IS NULL THEN
        RETURN;
      END IF;
      v_ticket := gen_random_uuid();
      t := clock_timestamp();
      INSERT INTO public.second_step_tickets (id, ticket_hash, browser_hash, person_id, org_id, purpose,
                                              pending_provider, pending_subject, created_at, expires_at)
        VALUES (v_ticket, p_ticket_hash, p_browser_hash, v_person, v_org,
                CASE v_held WHEN 'required' THEN 'verify' ELSE 'setup' END,
                CASE WHEN v_known IS NULL THEN v_idp END, CASE WHEN v_known IS NULL THEN v_subject END,
                t, t + CASE v_held WHEN 'required' THEN interval '5 minutes' ELSE interval '15 minutes' END);
      RETURN QUERY SELECT NULL::uuid, v_org, v_user, v_person, false, NULL::timestamptz, v_held, v_ticket;
      RETURN;
    END IF;
  END IF;

  t := clock_timestamp();
  -- 0072 (ADR-011 §2.3 rules 2 and 3): link the new identity to the person of the verified
  -- address (found or just provisioned). A second subject of one provider for the person, or a
  -- subject that meanwhile became someone else's, raises LRS03: the statement rolls back, so no
  -- session, no account, and the token is NOT consumed. (A concurrent first sign-in of the same
  -- identity waits on the unique (provider, subject) here and then finds the same person.)
  IF v_idp IS NOT NULL AND v_known IS NULL THEN
    BEGIN
      INSERT INTO public.user_identities (id, person_id, provider, subject, created_at, last_used_at)
        VALUES (gen_random_uuid(), v_person, v_idp, v_subject, t, t)
        ON CONFLICT (provider, subject) DO NOTHING;
    EXCEPTION WHEN unique_violation THEN
      RAISE EXCEPTION 'identity_conflict: the person has another identity of this provider'
        USING ERRCODE = 'LRS03';
    END;
    SELECT i.person_id INTO v_linked FROM public.user_identities i
      WHERE i.provider = v_idp AND i.subject = v_subject;
    IF v_linked IS DISTINCT FROM v_person THEN
      RAISE EXCEPTION 'identity_conflict: the identity belongs to another person'
        USING ERRCODE = 'LRS03';
    END IF;
  END IF;
  INSERT INTO public.sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at,
                               signed_in_at)
    VALUES (v_session, v_org, v_user, v_person, p_session_secret_hash, p_ip_hmac, t, t + p_session_ttl, t);
  INSERT INTO public.auth_events (id, org_id, kind, user_id, occurred_at)
    VALUES (gen_random_uuid(), v_org, 'signed_in', v_user, t);
  UPDATE public.people p SET last_sign_in_at = t WHERE p.id = v_person;
  IF v_known IS NOT NULL THEN
    UPDATE public.user_identities i SET last_used_at = greatest(i.last_used_at, t)
      WHERE i.provider = v_idp AND i.subject = v_subject;
  END IF;
  RETURN QUERY SELECT v_session, v_org, v_user, v_person, v_created, t + p_session_ttl,
                      NULL::text, NULL::uuid;
END
$$;
--> statement-breakpoint
-- The signature and the result every release calls stay; a person held for a second step gets
-- no row (and so no session) from it.
CREATE OR REPLACE FUNCTION sign_in_with_magic_link(
  p_token_hash text, p_session_secret_hash text, p_ip_hmac text, p_session_ttl interval,
  p_signups_per_ip_day integer, p_budget_limit_micros numeric, p_budget_currency text,
  p_binding_hash text DEFAULT NULL
) RETURNS TABLE(session_id uuid, org_id uuid, user_id uuid, person_id uuid, created boolean,
                expires_at timestamptz)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT c.session_id, c.org_id, c.user_id, c.person_id, c.created, c.expires_at
    FROM public.sign_in_core(p_token_hash, p_session_secret_hash, p_ip_hmac, p_session_ttl,
           p_signups_per_ip_day, p_budget_limit_micros, p_budget_currency, p_binding_hash, NULL, NULL) c
   WHERE c.session_id IS NOT NULL
$$;
--> statement-breakpoint
-- The first step of this release: a session as before, or `second_step` ('required' | 'setup')
-- with a ticket whose SHA-256 and whose browser cookie's SHA-256 the route made.
CREATE FUNCTION sign_in_first_step(
  p_token_hash text, p_session_secret_hash text, p_ip_hmac text, p_session_ttl interval,
  p_signups_per_ip_day integer, p_budget_limit_micros numeric, p_budget_currency text,
  p_binding_hash text, p_ticket_hash text, p_browser_hash text
) RETURNS TABLE(session_id uuid, org_id uuid, user_id uuid, person_id uuid, created boolean,
                expires_at timestamptz, second_step text, ticket_id uuid)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT * FROM public.sign_in_core(p_token_hash, p_session_secret_hash, p_ip_hmac, p_session_ttl,
    p_signups_per_ip_day, p_budget_limit_micros, p_budget_currency, p_binding_hash,
    coalesce(p_ticket_hash, ''), coalesce(p_browser_hash, ''))
$$;
--> statement-breakpoint
-- Call (a) of a ticket (§2.4 point 5): counts the try and commits, before any code is compared.
-- status: 'ok' (secrets follow), 'invalid' (one answer for every refusal), 'throttled', 'spent'.
-- p_kind 'app' counts the person's buckets; 'recovery' only the ticket's five.
-- person_id: the ticket's person once the ticket is found live, for this browser and purpose
-- (whatever the status after that); null for a dead, spent or foreign ticket, so a refusal names
-- nobody. retry_at: with 'throttled' only, the end of the 15-minute window two_step_count counted
-- in (for Retry-After); null otherwise. When both the window and the daily cap are over,
-- 'throttled' (§2.4 point 7: 429 when the window is also over its limit).
CREATE FUNCTION second_step_try(p_ticket_hash text, p_browser_hash text, p_purpose text, p_kind text)
RETURNS TABLE(status text, ticket_id uuid, db_step bigint, secret_sealed bytea, secret_key_id text,
              recovery_n smallint[], recovery_sealed bytea[], recovery_key_id text[],
              person_id uuid, retry_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  k public.second_step_tickets%ROWTYPE;
  st public.person_second_steps%ROWTYPE;
  now_ timestamptz;
  c text := 'ok';
BEGIN
  IF (p_ticket_hash ~ '^[0-9a-f]{64}$' AND p_browser_hash ~ '^[0-9a-f]{64}$'
      AND p_purpose IN ('verify', 'setup') AND p_kind IN ('app', 'recovery')) IS NOT TRUE THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::bigint, NULL::bytea, NULL::text,
                        NULL::smallint[], NULL::bytea[], NULL::text[], NULL::uuid, NULL::timestamptz;
    RETURN;
  END IF;
  SELECT * INTO k FROM public.second_step_tickets x WHERE x.ticket_hash = p_ticket_hash FOR UPDATE;
  -- The time is taken after the ticket's lock: a try that waited is judged when it runs.
  now_ := clock_timestamp();
  SELECT * INTO st FROM public.person_second_steps x WHERE x.person_id = k.person_id;
  -- A dead, spent or foreign ticket (another browser, another purpose) counts for nobody.
  IF k.id IS NULL OR k.consumed_at IS NOT NULL OR k.expires_at <= now_ OR k.tries >= 5
     OR k.browser_hash <> p_browser_hash OR k.purpose <> p_purpose
     OR EXISTS (SELECT 1 FROM public.people p WHERE p.id = k.person_id AND p.deleted_at IS NOT NULL)
     OR (p_purpose = 'verify' AND st.secret_sealed IS NULL)
     OR (p_purpose = 'setup' AND (st.secret_sealed IS NOT NULL OR p_kind <> 'app')) THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::bigint, NULL::bytea, NULL::text,
                        NULL::smallint[], NULL::bytea[], NULL::text[], NULL::uuid, NULL::timestamptz;
    RETURN;
  END IF;
  -- App codes first in the person's buckets (a setup ticket's code is the pending secret's), then
  -- the ticket's own count; both commit with the refusal.
  IF p_kind = 'app' THEN
    c := public.two_step_count(CASE p_purpose WHEN 'verify' THEN 'second_step' ELSE 'second_step_confirm' END,
                               k.person_id, now_);
  END IF;
  -- A setup try needs a live pending secret (the new app) to compare against; without one it is
  -- refused, still counted.
  IF c = 'ok' AND p_purpose = 'setup'
     AND (st.pending_sealed IS NULL OR st.pending_at <= now_ - interval '15 minutes') THEN
    c := 'invalid';
  END IF;
  -- A try let through records its kind: the finish (or setup confirm) that follows must claim that
  -- kind, and spends it. A refused try leaves nothing to claim.
  UPDATE public.second_step_tickets x
     SET tries = x.tries + 1, counted_kind = CASE WHEN c = 'ok' THEN p_kind END
   WHERE x.id = k.id;
  IF c <> 'ok' THEN
    -- The window two_step_count put this try in: its start (same expression) plus its 900 s.
    RETURN QUERY SELECT c, NULL::uuid, NULL::bigint, NULL::bytea, NULL::text,
                        NULL::smallint[], NULL::bytea[], NULL::text[], k.person_id,
                        CASE WHEN c = 'throttled'
                             THEN to_timestamp(floor(extract(epoch FROM now_) / 900) * 900 + 900) END;
    RETURN;
  END IF;
  IF p_purpose = 'setup' THEN
    -- The code of the pending secret (the new app), for second_step_confirm_ticket.
    RETURN QUERY SELECT 'ok'::text, k.id, public.two_step_db_step(), st.pending_sealed, st.pending_key_id,
                        NULL::smallint[], NULL::bytea[], NULL::text[], k.person_id, NULL::timestamptz;
    RETURN;
  END IF;
  IF p_kind = 'app' THEN
    RETURN QUERY SELECT 'ok'::text, k.id, public.two_step_db_step(), st.secret_sealed, st.secret_key_id,
                        NULL::smallint[], NULL::bytea[], NULL::text[], k.person_id, NULL::timestamptz;
  ELSE
    RETURN QUERY SELECT 'ok'::text, k.id, public.two_step_db_step(), NULL::bytea, NULL::text,
                        array_agg(r.n ORDER BY r.n), array_agg(r.code_sealed ORDER BY r.n),
                        array_agg(r.key_id ORDER BY r.n), k.person_id, NULL::timestamptz
                   FROM public.person_recovery_codes r
                  WHERE r.person_id = k.person_id AND r.used_at IS NULL;
  END IF;
END
$$;
--> statement-breakpoint
-- Call (b) of a `verify` ticket (§2.4 point 5): only after a match. Under the person's lock it
-- consumes the ticket, claims the step or the recovery code, re-checks the person and the
-- account, links the pending identity and makes the session with its second step. No row back:
-- the same answer as a wrong code (§2.4 point 6). LRS02 for a locked account, LRS03 for an
-- identity conflict, as at the first step.
CREATE FUNCTION second_step_finish(p_ticket_id uuid, p_ticket_hash text, p_browser_hash text,
  p_step bigint, p_recovery_n integer, p_session_secret_hash text, p_ip_hmac text, p_session_ttl interval)
RETURNS TABLE(session_id uuid, org_id uuid, user_id uuid, person_id uuid, expires_at timestamptz,
              second_step_via text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  k public.second_step_tickets%ROWTYPE;
  v_person uuid;
  v_user uuid;
  v_via text;
  v_linked uuid;
  v_session uuid := gen_random_uuid();
  t timestamptz;
BEGIN
  IF (p_ticket_id IS NOT NULL AND p_ticket_hash ~ '^[0-9a-f]{64}$' AND p_browser_hash ~ '^[0-9a-f]{64}$'
      AND p_session_secret_hash ~ '^[0-9a-f]{64}$' AND p_ip_hmac ~ '^[0-9a-f]{64}$'
      AND p_session_ttl > interval '0' AND p_session_ttl <= interval '8 hours') IS NOT TRUE THEN
    RAISE EXCEPTION 'second_step_finish: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT x.person_id INTO v_person FROM public.second_step_tickets x WHERE x.id = p_ticket_id;
  IF v_person IS NULL THEN
    RETURN;
  END IF;
  PERFORM 1 FROM public.people p WHERE p.id = v_person FOR NO KEY UPDATE;
  SELECT * INTO k FROM public.second_step_tickets x WHERE x.id = p_ticket_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  t := clock_timestamp();
  IF k.ticket_hash <> p_ticket_hash OR k.browser_hash <> p_browser_hash OR k.purpose <> 'verify'
     OR k.consumed_at IS NOT NULL OR k.expires_at <= t
     OR EXISTS (SELECT 1 FROM public.people p WHERE p.id = v_person AND p.deleted_at IS NOT NULL)
     OR NOT EXISTS (SELECT 1 FROM public.person_second_steps x
                     WHERE x.person_id = v_person AND x.secret_sealed IS NOT NULL) THEN
    RETURN;
  END IF;
  -- Only after a try second_step_try counted on this ticket, of the kind claimed here; one counted
  -- try, one attempt (spent even when the claim fails).
  UPDATE public.second_step_tickets x SET counted_kind = NULL WHERE x.id = k.id;
  v_via := CASE WHEN p_step IS NOT NULL AND p_recovery_n IS NULL THEN 'app'
                WHEN p_step IS NULL AND p_recovery_n IS NOT NULL THEN 'recovery' END;
  IF v_via IS NULL OR k.counted_kind IS DISTINCT FROM v_via THEN
    RETURN;
  END IF;
  IF public.org_locked(k.org_id) THEN
    RAISE EXCEPTION 'account_locked: the account is locked' USING ERRCODE = 'LRS02';
  END IF;
  v_via := public.two_step_claim(v_person, p_step, p_recovery_n, t);
  IF v_via IS NULL THEN
    RETURN;
  END IF;
  UPDATE public.second_step_tickets x SET consumed_at = t WHERE x.id = k.id;
  PERFORM public.two_step_link_identity(v_person, k.pending_provider, k.pending_subject, t);
  SELECT u.id INTO v_user FROM public.users u WHERE u.person_id = v_person AND u.org_id = k.org_id;
  INSERT INTO public.sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at,
                               expires_at, second_step_at, second_step_via, signed_in_at)
    VALUES (v_session, k.org_id, v_user, v_person, p_session_secret_hash, p_ip_hmac, t,
            t + p_session_ttl, t, v_via, k.created_at);
  INSERT INTO public.auth_events (id, org_id, kind, user_id, occurred_at)
    VALUES (gen_random_uuid(), k.org_id, 'signed_in', v_user, t);
  UPDATE public.people p SET last_sign_in_at = t WHERE p.id = v_person;
  RETURN QUERY SELECT v_session, k.org_id, v_user, v_person, t + p_session_ttl, v_via;
END
$$;
--> statement-breakpoint
-- A live session named by its id AND its secret's hash (§2.4 point 10), of a person not deleted,
-- in an org not locked. Internal: not granted.
CREATE FUNCTION two_step_session(p_session uuid, p_secret_hash text)
RETURNS TABLE(person_id uuid, user_id uuid, org_id uuid, signed_in_at timestamptz, second_step_via text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT s.person_id, s.user_id, s.org_id, s.signed_in_at, s.second_step_via
    FROM public.sessions s JOIN public.people p ON p.id = s.person_id
   WHERE s.id = p_session AND s.secret_hash = p_secret_hash AND p_secret_hash ~ '^[0-9a-f]{64}$'
     AND s.revoked_at IS NULL AND s.expires_at > clock_timestamp() AND p.deleted_at IS NULL
     AND NOT public.org_locked(s.org_id)
$$;
--> statement-breakpoint
-- Call (a) in a session (§2.3: every route that takes a code). p_kind 'app' or 'recovery' (a code
-- of the active step: class second_step_session, per person) or 'pending' (the new app's code
-- for confirm: class second_step_confirm). 'ok' with what the API compares; 'invalid',
-- 'throttled' or 'spent'. retry_at: with 'throttled' only, the end of the 15-minute window
-- two_step_count counted in (for Retry-After); null otherwise.
CREATE FUNCTION two_step_code_try(p_session uuid, p_secret_hash text, p_kind text)
RETURNS TABLE(status text, db_step bigint, secret_sealed bytea, secret_key_id text,
              pending_sealed bytea, pending_key_id text,
              recovery_n smallint[], recovery_sealed bytea[], recovery_key_id text[],
              retry_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  s record;
  st public.person_second_steps%ROWTYPE;
  now_ timestamptz := clock_timestamp();
  c text := 'ok';
BEGIN
  SELECT * INTO s FROM public.two_step_session(p_session, p_secret_hash);
  IF s.person_id IS NULL OR p_kind NOT IN ('app', 'recovery', 'pending') OR p_kind IS NULL THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::bigint, NULL::bytea, NULL::text, NULL::bytea, NULL::text,
                        NULL::smallint[], NULL::bytea[], NULL::text[], NULL::timestamptz;
    RETURN;
  END IF;
  c := public.two_step_count(CASE p_kind WHEN 'pending' THEN 'second_step_confirm'
                                         ELSE 'second_step_session' END, s.person_id, now_);
  IF c <> 'ok' THEN
    -- The window two_step_count put this try in: its start (same expression) plus its 900 s.
    RETURN QUERY SELECT c, NULL::bigint, NULL::bytea, NULL::text, NULL::bytea, NULL::text,
                        NULL::smallint[], NULL::bytea[], NULL::text[],
                        CASE WHEN c = 'throttled'
                             THEN to_timestamp(floor(extract(epoch FROM now_) / 900) * 900 + 900) END;
    RETURN;
  END IF;
  SELECT * INTO st FROM public.person_second_steps x WHERE x.person_id = s.person_id;
  RETURN QUERY SELECT 'ok'::text, public.two_step_db_step(),
    CASE WHEN p_kind = 'app' THEN st.secret_sealed END, CASE WHEN p_kind = 'app' THEN st.secret_key_id END,
    CASE WHEN p_kind = 'pending' AND st.pending_at > now_ - interval '15 minutes' THEN st.pending_sealed END,
    CASE WHEN p_kind = 'pending' AND st.pending_at > now_ - interval '15 minutes' THEN st.pending_key_id END,
    r.ns, r.sealed, r.keys, NULL::timestamptz
    FROM (SELECT array_agg(x.n ORDER BY x.n) ns, array_agg(x.code_sealed ORDER BY x.n) sealed,
                 array_agg(x.key_id ORDER BY x.n) keys
            FROM public.person_recovery_codes x
           WHERE p_kind = 'recovery' AND x.person_id = s.person_id AND x.used_at IS NULL) r;
END
$$;
--> statement-breakpoint
-- `setup` (§2.3): stores a pending secret. With the step off the session must be at most 10
-- minutes old (LRS10 sign_in_again). With it on, a claimed code is needed, except in the first 15
-- minutes of a session made with a recovery code. The active secret is never touched here.
CREATE FUNCTION two_step_begin(p_session uuid, p_secret_hash text, p_sealed bytea, p_key_id text,
  p_step bigint, p_recovery_n integer) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  s record;
  on_ boolean;
  t timestamptz;
BEGIN
  SELECT * INTO s FROM public.two_step_session(p_session, p_secret_hash);
  IF s.person_id IS NULL THEN
    RAISE EXCEPTION 'two_step_begin: no session' USING ERRCODE = 'LRS11';
  END IF;
  PERFORM 1 FROM public.people p WHERE p.id = s.person_id FOR NO KEY UPDATE;
  -- Read again under the lock: a reset or revocation that held it has ended this session.
  SELECT * INTO s FROM public.two_step_session(p_session, p_secret_hash);
  IF s.person_id IS NULL THEN
    RAISE EXCEPTION 'two_step: no session' USING ERRCODE = 'LRS11';
  END IF;
  t := clock_timestamp();
  on_ := EXISTS (SELECT 1 FROM public.person_second_steps x
                  WHERE x.person_id = s.person_id AND x.secret_sealed IS NOT NULL);
  -- A session with no signed_in_at (made before 0206) counts as too old (§2.8).
  IF NOT on_ AND coalesce(s.signed_in_at <= t - interval '10 minutes', true) THEN
    RAISE EXCEPTION 'sign_in_again: the session is older than 10 minutes' USING ERRCODE = 'LRS10';
  END IF;
  IF on_ AND NOT coalesce(s.second_step_via = 'recovery' AND s.signed_in_at > t - interval '15 minutes', false)
     AND public.two_step_claim(s.person_id, p_step, p_recovery_n, t) IS NULL THEN
    RAISE EXCEPTION 'two_step_begin: no valid code' USING ERRCODE = 'LRS12';
  END IF;
  INSERT INTO public.person_second_steps AS x (person_id, pending_sealed, pending_key_id, pending_at)
    VALUES (s.person_id, p_sealed, p_key_id, t)
    ON CONFLICT (person_id) DO UPDATE
      SET pending_sealed = EXCLUDED.pending_sealed, pending_key_id = EXCLUDED.pending_key_id,
          pending_at = EXCLUDED.pending_at;
END
$$;
--> statement-breakpoint
-- Internal: swaps the pending secret in (step p_step of the NEW secret, compared by the API after
-- two_step_code_try counted it), replaces the ten recovery codes, writes the event. Caller holds
-- the person's lock.
CREATE FUNCTION two_step_enable(p_person uuid, p_pending bytea, p_step bigint, p_codes bytea[],
  p_key_id text, p_at timestamptz) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  st public.person_second_steps%ROWTYPE;
  d bigint := public.two_step_db_step();
BEGIN
  IF p_step IS NULL OR p_step NOT BETWEEN d - 1 AND d + 1
     OR coalesce(array_length(p_codes, 1), 0) <> 10 OR array_position(p_codes, NULL) IS NOT NULL THEN
    RETURN false;
  END IF;
  SELECT * INTO st FROM public.person_second_steps x WHERE x.person_id = p_person FOR UPDATE;
  -- Bound to the pending secret the API compared: a setup in between replaced it.
  IF st.pending_sealed IS NULL OR st.pending_at <= p_at - interval '15 minutes'
     OR st.pending_sealed IS DISTINCT FROM p_pending THEN
    RETURN false;
  END IF;
  UPDATE public.person_second_steps x
     SET secret_sealed = x.pending_sealed, secret_key_id = x.pending_key_id, enabled_at = p_at,
         last_step = greatest(x.last_step, p_step),
         pending_sealed = NULL, pending_key_id = NULL, pending_at = NULL
   WHERE x.person_id = p_person;
  DELETE FROM public.person_recovery_codes r WHERE r.person_id = p_person;
  INSERT INTO public.person_recovery_codes (person_id, n, code_sealed, key_id, created_at)
    SELECT p_person, i::smallint, p_codes[i], p_key_id, p_at FROM generate_series(1, 10) i;
  UPDATE public.second_step_tickets k SET consumed_at = p_at
   WHERE k.person_id = p_person AND k.consumed_at IS NULL;
  PERFORM public.two_step_event(p_person,
    CASE WHEN st.secret_sealed IS NULL THEN 'two_step_enabled' ELSE 'two_step_replaced' END, p_at);
  RETURN true;
END
$$;
--> statement-breakpoint
-- `confirm` in a session (§2.3): turns the step on or swaps in the new app, a new set of codes,
-- and revokes every other session of the person, under the person's lock. §2.8: the session that
-- confirmed is replaced (a session row changes only by its revocation) by one with the secret hash
-- p_new_secret_hash that records the step just passed (second_step_at now, via 'app'), with the
-- org, user, person, signed_in_at and expiry of the one it replaces, as the client switch does.
-- Returns the new session's id, or null when nothing was turned on (and nothing was written).
CREATE FUNCTION two_step_confirm(p_session uuid, p_secret_hash text, p_new_secret_hash text,
  p_pending bytea, p_step bigint, p_codes bytea[], p_key_id text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  s record;
  o public.sessions%ROWTYPE;
  t timestamptz;
  v_new uuid := gen_random_uuid();
BEGIN
  IF (p_new_secret_hash ~ '^[0-9a-f]{64}$' AND p_new_secret_hash IS DISTINCT FROM p_secret_hash) IS NOT TRUE THEN
    RAISE EXCEPTION 'two_step_confirm: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT * INTO s FROM public.two_step_session(p_session, p_secret_hash);
  IF s.person_id IS NULL THEN
    RETURN NULL;
  END IF;
  PERFORM 1 FROM public.people p WHERE p.id = s.person_id FOR NO KEY UPDATE;
  -- Read again under the lock: a reset or revocation that held it has ended this session.
  SELECT * INTO s FROM public.two_step_session(p_session, p_secret_hash);
  IF s.person_id IS NULL THEN
    RAISE EXCEPTION 'two_step: no session' USING ERRCODE = 'LRS11';
  END IF;
  SELECT x.* INTO o FROM public.sessions x WHERE x.id = p_session FOR UPDATE;
  t := greatest(clock_timestamp(), o.created_at);
  IF NOT public.two_step_enable(s.person_id, p_pending, p_step, p_codes, p_key_id, t) THEN
    RETURN NULL;
  END IF;
  -- Every other session of the person, then the confirming one, which the new one replaces.
  PERFORM public.two_step_revoke_sessions(s.person_id, p_session, t);
  UPDATE public.sessions x SET revoked_at = t WHERE x.id = p_session;
  INSERT INTO public.sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at,
                               expires_at, second_step_at, second_step_via, signed_in_at)
    VALUES (v_new, o.org_id, o.user_id, o.person_id, p_new_secret_hash, o.ip_hmac, t,
            o.expires_at, t, 'app', o.signed_in_at);
  RETURN v_new;
END
$$;
--> statement-breakpoint
-- A `setup` ticket (§2.7: the account requires it and the person has none): stores the pending
-- secret. The ticket is the credential; it is dead once the person has an active step.
CREATE FUNCTION second_step_setup_ticket(p_ticket_hash text, p_browser_hash text, p_sealed bytea,
  p_key_id text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  k public.second_step_tickets%ROWTYPE;
  v_person uuid;
  t timestamptz;
BEGIN
  IF (p_ticket_hash ~ '^[0-9a-f]{64}$' AND p_browser_hash ~ '^[0-9a-f]{64}$'
      AND octet_length(p_sealed) BETWEEN 40 AND 200 AND p_key_id ~ '^[a-z0-9_-]{1,32}$') IS NOT TRUE THEN
    RETURN false;
  END IF;
  SELECT x.person_id INTO v_person FROM public.second_step_tickets x WHERE x.ticket_hash = p_ticket_hash;
  IF v_person IS NULL THEN
    RETURN false;
  END IF;
  PERFORM 1 FROM public.people p WHERE p.id = v_person FOR NO KEY UPDATE;
  SELECT * INTO k FROM public.second_step_tickets x WHERE x.ticket_hash = p_ticket_hash FOR UPDATE;
  t := clock_timestamp();
  IF k.browser_hash <> p_browser_hash OR k.purpose <> 'setup' OR k.consumed_at IS NOT NULL
     OR k.expires_at <= t OR k.tries >= 5
     OR EXISTS (SELECT 1 FROM public.people p WHERE p.id = v_person AND p.deleted_at IS NOT NULL)
     OR EXISTS (SELECT 1 FROM public.person_second_steps x
                 WHERE x.person_id = v_person AND x.secret_sealed IS NOT NULL) THEN
    RETURN false;
  END IF;
  INSERT INTO public.person_second_steps AS x (person_id, pending_sealed, pending_key_id, pending_at)
    VALUES (v_person, p_sealed, p_key_id, t)
    ON CONFLICT (person_id) DO UPDATE
      SET pending_sealed = EXCLUDED.pending_sealed, pending_key_id = EXCLUDED.pending_key_id,
          pending_at = EXCLUDED.pending_at;
  RETURN true;
END
$$;
--> statement-breakpoint
-- The person of a live `setup` ticket bound to this browser (§2.7), found as second_step_try
-- finds one; counts nothing, changes nothing. Null for a dead, spent, foreign or verify ticket,
-- and once the person has an active step.
CREATE FUNCTION second_step_setup_person(p_ticket_hash text, p_browser_hash text) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT k.person_id
    FROM public.second_step_tickets k
   WHERE p_ticket_hash ~ '^[0-9a-f]{64}$' AND p_browser_hash ~ '^[0-9a-f]{64}$'
     AND k.ticket_hash = p_ticket_hash AND k.browser_hash = p_browser_hash AND k.purpose = 'setup'
     AND k.consumed_at IS NULL AND k.expires_at > clock_timestamp() AND k.tries < 5
     AND NOT EXISTS (SELECT 1 FROM public.people p WHERE p.id = k.person_id AND p.deleted_at IS NOT NULL)
     AND NOT EXISTS (SELECT 1 FROM public.person_second_steps x
                      WHERE x.person_id = k.person_id AND x.secret_sealed IS NOT NULL)
$$;
--> statement-breakpoint
-- `confirm` with a `setup` ticket: after second_step_try(..., 'setup', 'app') counted the try and
-- the API matched the code of the pending secret. Turns the step on and makes the session.
CREATE FUNCTION second_step_confirm_ticket(p_ticket_id uuid, p_ticket_hash text, p_browser_hash text,
  p_pending bytea, p_step bigint, p_codes bytea[], p_key_id text, p_session_secret_hash text, p_ip_hmac text,
  p_session_ttl interval)
RETURNS TABLE(session_id uuid, org_id uuid, user_id uuid, person_id uuid, expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  k public.second_step_tickets%ROWTYPE;
  v_person uuid;
  v_user uuid;
  v_session uuid := gen_random_uuid();
  t timestamptz;
BEGIN
  IF (p_ticket_id IS NOT NULL AND p_ticket_hash ~ '^[0-9a-f]{64}$' AND p_browser_hash ~ '^[0-9a-f]{64}$'
      AND p_session_secret_hash ~ '^[0-9a-f]{64}$' AND p_ip_hmac ~ '^[0-9a-f]{64}$'
      AND p_session_ttl > interval '0' AND p_session_ttl <= interval '8 hours') IS NOT TRUE THEN
    RAISE EXCEPTION 'second_step_confirm_ticket: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT x.person_id INTO v_person FROM public.second_step_tickets x WHERE x.id = p_ticket_id;
  IF v_person IS NULL THEN
    RETURN;
  END IF;
  PERFORM 1 FROM public.people p WHERE p.id = v_person FOR NO KEY UPDATE;
  SELECT * INTO k FROM public.second_step_tickets x WHERE x.id = p_ticket_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  t := clock_timestamp();
  IF k.ticket_hash <> p_ticket_hash OR k.browser_hash <> p_browser_hash OR k.purpose <> 'setup'
     OR k.consumed_at IS NOT NULL OR k.expires_at <= t
     OR EXISTS (SELECT 1 FROM public.people p WHERE p.id = v_person AND p.deleted_at IS NOT NULL)
     OR EXISTS (SELECT 1 FROM public.person_second_steps x
                 WHERE x.person_id = v_person AND x.secret_sealed IS NOT NULL) THEN
    RETURN;
  END IF;
  -- Only after an app try second_step_try counted on this ticket; one counted try, one attempt.
  UPDATE public.second_step_tickets x SET counted_kind = NULL WHERE x.id = k.id;
  IF k.counted_kind IS DISTINCT FROM 'app' THEN
    RETURN;
  END IF;
  IF public.org_locked(k.org_id) THEN
    RAISE EXCEPTION 'account_locked: the account is locked' USING ERRCODE = 'LRS02';
  END IF;
  IF NOT public.two_step_enable(v_person, p_pending, p_step, p_codes, p_key_id, t) THEN
    RETURN;
  END IF;
  UPDATE public.second_step_tickets x SET consumed_at = t WHERE x.id = k.id;
  PERFORM public.two_step_link_identity(v_person, k.pending_provider, k.pending_subject, t);
  PERFORM public.two_step_revoke_sessions(v_person, NULL, t);
  SELECT u.id INTO v_user FROM public.users u WHERE u.person_id = v_person AND u.org_id = k.org_id;
  INSERT INTO public.sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at,
                               expires_at, second_step_at, second_step_via, signed_in_at)
    VALUES (v_session, k.org_id, v_user, v_person, p_session_secret_hash, p_ip_hmac, t,
            t + p_session_ttl, t, 'app', k.created_at);
  INSERT INTO public.auth_events (id, org_id, kind, user_id, occurred_at)
    VALUES (gen_random_uuid(), k.org_id, 'signed_in', v_user, t);
  UPDATE public.people p SET last_sign_in_at = t WHERE p.id = v_person;
  RETURN QUERY SELECT v_session, k.org_id, v_user, v_person, t + p_session_ttl;
END
$$;
--> statement-breakpoint
-- `disable` (§2.3): claims the code itself before removing anything; refused while an account of
-- the person requires the step. Removes the row, its secrets and codes; revokes every other
-- session. Answers 'ok', or why nothing was done: 'no_session', 'required' (checked first, no code
-- claimed), 'wrong_code' (no step or recovery code could be claimed).
CREATE FUNCTION two_step_disable(p_session uuid, p_secret_hash text, p_step bigint, p_recovery_n integer)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  s record;
  t timestamptz;
BEGIN
  SELECT * INTO s FROM public.two_step_session(p_session, p_secret_hash);
  IF s.person_id IS NULL THEN
    RETURN 'no_session';
  END IF;
  PERFORM 1 FROM public.people p WHERE p.id = s.person_id FOR NO KEY UPDATE;
  -- Read again under the lock: a reset or revocation that held it has ended this session.
  SELECT * INTO s FROM public.two_step_session(p_session, p_secret_hash);
  IF s.person_id IS NULL THEN
    RAISE EXCEPTION 'two_step: no session' USING ERRCODE = 'LRS11';
  END IF;
  t := clock_timestamp();
  IF public.two_step_required_for(s.person_id) THEN
    RETURN 'required';
  END IF;
  IF public.two_step_claim(s.person_id, p_step, p_recovery_n, t) IS NULL THEN
    RETURN 'wrong_code';
  END IF;
  DELETE FROM public.person_second_steps x WHERE x.person_id = s.person_id;
  UPDATE public.second_step_tickets k SET consumed_at = t
   WHERE k.person_id = s.person_id AND k.consumed_at IS NULL;
  PERFORM public.two_step_event(s.person_id, 'two_step_disabled', t);
  PERFORM public.two_step_revoke_sessions(s.person_id, p_session, t);
  RETURN 'ok';
END
$$;
--> statement-breakpoint
-- `recovery-codes` (§2.3): a new set after a claimed code; every older code is void.
CREATE FUNCTION two_step_new_recovery_codes(p_session uuid, p_secret_hash text, p_step bigint,
  p_recovery_n integer, p_codes bytea[], p_key_id text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  s record;
  t timestamptz;
BEGIN
  SELECT * INTO s FROM public.two_step_session(p_session, p_secret_hash);
  IF s.person_id IS NULL OR coalesce(array_length(p_codes, 1), 0) <> 10
     OR array_position(p_codes, NULL) IS NOT NULL THEN
    RETURN false;
  END IF;
  PERFORM 1 FROM public.people p WHERE p.id = s.person_id FOR NO KEY UPDATE;
  -- Read again under the lock: a reset or revocation that held it has ended this session.
  SELECT * INTO s FROM public.two_step_session(p_session, p_secret_hash);
  IF s.person_id IS NULL THEN
    RAISE EXCEPTION 'two_step: no session' USING ERRCODE = 'LRS11';
  END IF;
  t := clock_timestamp();
  IF public.two_step_claim(s.person_id, p_step, p_recovery_n, t) IS NULL THEN
    RETURN false;
  END IF;
  DELETE FROM public.person_recovery_codes r WHERE r.person_id = s.person_id;
  INSERT INTO public.person_recovery_codes (person_id, n, code_sealed, key_id, created_at)
    SELECT s.person_id, i::smallint, p_codes[i], p_key_id, t FROM generate_series(1, 10) i;
  -- A ticket alive now was issued against the old codes: it ends, as on enable and disable.
  UPDATE public.second_step_tickets k SET consumed_at = t
   WHERE k.person_id = s.person_id AND k.consumed_at IS NULL;
  PERFORM public.two_step_event(s.person_id, 'recovery_codes_replaced', t);
  PERFORM public.two_step_revoke_sessions(s.person_id, p_session, t);
  RETURN true;
END
$$;
--> statement-breakpoint
-- `GET /v1/auth/second-step`: nothing of any secret.
CREATE FUNCTION two_step_status(p_session uuid, p_secret_hash text)
RETURNS TABLE(enabled boolean, recovery_codes_left integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM public.person_second_steps x
                  WHERE x.person_id = s.person_id AND x.secret_sealed IS NOT NULL),
         (SELECT count(*)::integer FROM public.person_recovery_codes r
           WHERE r.person_id = s.person_id AND r.used_at IS NULL)
    FROM public.two_step_session(p_session, p_secret_hash) s
$$;
--> statement-breakpoint
-- §2.7: the holder of the account (its platform org) sets the requirement, with a current code
-- of their own active step, on and off alike. Answers 'ok', or why nothing was done, in this
-- order: 'no_session', 'invalid' (p_required null), 'not_holder' (the session's person does not
-- hold the account of its org, also when a handover committed while waiting for the lock),
-- 'wrong_code' (no step or recovery code could be claimed).
CREATE FUNCTION two_step_set_required(p_session uuid, p_secret_hash text, p_required boolean,
  p_step bigint, p_recovery_n integer) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  s record;
  t timestamptz;
  v_account uuid;
BEGIN
  SELECT * INTO s FROM public.two_step_session(p_session, p_secret_hash);
  -- The account is the parent of the session's org, never an argument.
  SELECT a.id INTO v_account FROM public.organizations c JOIN public.organizations a ON a.id = c.parent_org_id
   WHERE c.id = s.org_id AND a.kind = 'platform' AND a.holder_person_id = s.person_id;
  IF s.person_id IS NULL THEN
    RETURN 'no_session';
  END IF;
  IF p_required IS NULL THEN
    RETURN 'invalid';
  END IF;
  IF v_account IS NULL THEN
    RETURN 'not_holder';
  END IF;
  PERFORM 1 FROM public.people p WHERE p.id = s.person_id FOR NO KEY UPDATE;
  -- Read again under the lock: a reset or revocation that held it has ended this session.
  SELECT * INTO s FROM public.two_step_session(p_session, p_secret_hash);
  IF s.person_id IS NULL THEN
    RAISE EXCEPTION 'two_step: no session' USING ERRCODE = 'LRS11';
  END IF;
  -- The holder too, under the lock: a handover that committed meanwhile ends this person's right.
  -- The account row is locked so no handover commits between this check and the update.
  PERFORM 1 FROM public.organizations c JOIN public.organizations a ON a.id = c.parent_org_id
   WHERE c.id = s.org_id AND a.id = v_account AND a.kind = 'platform'
     AND a.holder_person_id = s.person_id
     FOR NO KEY UPDATE OF a;
  IF NOT FOUND THEN
    RETURN 'not_holder';
  END IF;
  t := clock_timestamp();
  IF public.two_step_claim(s.person_id, p_step, p_recovery_n, t) IS NULL THEN
    RETURN 'wrong_code';
  END IF;
  UPDATE public.organizations a SET require_two_step = p_required WHERE a.id = v_account;
  INSERT INTO public.auth_events (id, org_id, kind, user_id, occurred_at)
    VALUES (gen_random_uuid(), s.org_id, 'two_step_required_set', s.user_id, t);
  RETURN 'ok';
END
$$;
--> statement-breakpoint
-- §2.5: the operator reset. Run by an operator only (no grant to any role): turns the step off,
-- removes the secrets and codes, revokes every session, every live human key, every chat identity
-- and every unused chat link code of the person, in every organization. Returns the keys revoked.
CREATE FUNCTION two_step_operator_reset(p_person uuid) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  t timestamptz;
  n integer;
BEGIN
  PERFORM 1 FROM public.people p WHERE p.id = p_person FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN 0;
  END IF;
  t := clock_timestamp();
  DELETE FROM public.person_second_steps x WHERE x.person_id = p_person;
  UPDATE public.second_step_tickets k SET consumed_at = t
   WHERE k.person_id = p_person AND k.consumed_at IS NULL;
  PERFORM public.two_step_event(p_person, 'two_step_reset', t);
  PERFORM public.two_step_revoke_sessions(p_person, NULL, t);
  UPDATE public.api_keys k SET revoked_at = t
   WHERE k.revoked_at IS NULL AND k.user_id IN (SELECT u.id FROM public.users u WHERE u.person_id = p_person);
  GET DIAGNOSTICS n = ROW_COUNT;
  -- §2.5: a chat account linked by whoever held the person's sign-in can approve; it goes too, as
  -- revoke_chat_identity (0074) ends one (state 'revoked', for good), and an unused link code is
  -- spent as redeem_chat_link_code spends it (used_at), so it can no longer be redeemed.
  UPDATE public.chat_identities i SET state = 'revoked', revoked_at = t
   WHERE i.state IN ('pending', 'live')
     AND i.user_id IN (SELECT u.id FROM public.users u WHERE u.person_id = p_person);
  UPDATE public.chat_link_codes l SET used_at = t
   WHERE l.used_at IS NULL
     AND l.user_id IN (SELECT u.id FROM public.users u WHERE u.person_id = p_person);
  RETURN n;
END
$$;
--> statement-breakpoint
-- Hourly housekeeping (§3): pending secrets older than 15 minutes, tickets older than a day.
CREATE FUNCTION two_step_housekeeping() RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  UPDATE public.person_second_steps x SET pending_sealed = NULL, pending_key_id = NULL, pending_at = NULL
   WHERE x.pending_at <= clock_timestamp() - interval '15 minutes';
  DELETE FROM public.person_second_steps x WHERE x.secret_sealed IS NULL AND x.pending_sealed IS NULL;
  DELETE FROM public.second_step_tickets k WHERE k.created_at <= clock_timestamp() - interval '1 day';
$$;
--> statement-breakpoint
-- ADR-041 §2.6, §2.7, §2.8: the client switch (0089) takes the person's row lock first and copies
-- signed_in_at and the second step to the session it makes. Otherwise unchanged.
CREATE OR REPLACE FUNCTION switch_session_client(p_session uuid, p_secret_hash text, p_client uuid,
  p_new_secret_hash text, p_ip_hmac text)
RETURNS TABLE (outcome text, session_id uuid, org_id uuid, user_id uuid, person_id uuid, expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  s public.sessions%ROWTYPE;
  t timestamptz;
  v_org uuid;
  v_user uuid;
  v_new uuid := gen_random_uuid();
  v_person uuid;
BEGIN
  IF (p_session IS NOT NULL AND p_client IS NOT NULL AND p_secret_hash ~ '^[0-9a-f]{64}$'
      AND p_new_secret_hash ~ '^[0-9a-f]{64}$' AND p_ip_hmac ~ '^[0-9a-f]{64}$'
      AND p_new_secret_hash <> p_secret_hash) IS NOT TRUE THEN
    RAISE EXCEPTION 'switch_session_client: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- The person's lock before the session's row lock (the order of every two-step change), so a
  -- switch that races a revocation sees it.
  SELECT x.person_id INTO v_person FROM public.sessions x WHERE x.id = p_session;
  IF v_person IS NOT NULL THEN
    PERFORM 1 FROM public.people p WHERE p.id = v_person FOR NO KEY UPDATE;
  END IF;
  SELECT x.* INTO s FROM public.sessions x
    WHERE x.id = p_session AND x.secret_hash = p_secret_hash FOR UPDATE;
  t := clock_timestamp();
  IF NOT FOUND OR s.revoked_at IS NOT NULL OR s.expires_at <= t
     OR EXISTS (SELECT 1 FROM public.people p WHERE p.id = s.person_id AND p.deleted_at IS NOT NULL) THEN
    RETURN QUERY SELECT 'invalid_session'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::timestamptz;
    RETURN;
  END IF;
  IF public.org_locked(s.org_id) THEN
    RETURN QUERY SELECT 'locked'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::timestamptz;
    RETURN;
  END IF;
  SELECT c.org_id, c.user_id INTO v_org, v_user
    FROM public.session_client_targets(s.person_id, s.org_id) c WHERE c.org_id = p_client;
  IF v_org IS NULL THEN
    RETURN QUERY SELECT 'not_found'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::timestamptz;
    RETURN;
  END IF;
  IF public.org_locked(v_org) THEN
    RETURN QUERY SELECT 'locked'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::timestamptz;
    RETURN;
  END IF;
  -- ADR-041 §3 (test 30): a session that never passed the step does not enter a client of an account
  -- that requires it (or the account itself); nothing is written, the person signs in again.
  IF s.second_step_at IS NULL AND EXISTS (
       SELECT 1 FROM public.organizations c
         JOIN public.organizations a ON a.id = c.id OR a.id = c.parent_org_id
        WHERE c.id = v_org AND a.kind = 'platform' AND a.require_two_step) THEN
    RETURN QUERY SELECT 'sign_in_again'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::timestamptz;
    RETURN;
  END IF;
  t := greatest(t, s.created_at);
  UPDATE public.sessions x SET revoked_at = t WHERE x.id = s.id;
  -- Not a renewal: the new session ends when the old one would have (ADR-005 §12 item 4).
  INSERT INTO public.sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at,
                               second_step_at, second_step_via, signed_in_at)
    VALUES (v_new, v_org, v_user, s.person_id, p_new_secret_hash, p_ip_hmac, t, s.expires_at,
            s.second_step_at, s.second_step_via, s.signed_in_at);
  INSERT INTO public.auth_events (id, org_id, kind, user_id, occurred_at)
    VALUES (gen_random_uuid(), v_org, 'session_client_switched', v_user, t);
  RETURN QUERY SELECT 'switched'::text, v_new, v_org, v_user, s.person_id, s.expires_at;
END
$$;
--> statement-breakpoint
-- §3: require_two_step is set only by the table owner (two_step_set_required, migrations), as
-- holder_person_id (0167): no runtime role lifts it.
CREATE FUNCTION guard_organizations_two_step() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF (TG_OP = 'INSERT' AND NEW.require_two_step
      OR TG_OP = 'UPDATE' AND NEW.require_two_step IS DISTINCT FROM OLD.require_two_step)
     AND current_user IS DISTINCT FROM (SELECT pg_catalog.pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID)
     AND (SELECT r.rolsuper FROM pg_catalog.pg_roles r WHERE r.rolname = current_user) IS NOT TRUE THEN
    RAISE EXCEPTION 'organizations: require_two_step is set only by the table owner'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER organizations_two_step_guard AFTER INSERT OR UPDATE ON "organizations"
  FOR EACH ROW EXECUTE FUNCTION guard_organizations_two_step();
--> statement-breakpoint
REVOKE ALL ON FUNCTION guard_organizations_two_step() FROM PUBLIC;
--> statement-breakpoint
-- ADR-041: the six-digit code's first step of this release: the body of verify_sign_in_code (0166)
-- with the ticket's two hashes; the old signature stays and gives a held person no row.
CREATE FUNCTION verify_sign_in_code_first_step(
  p_email text,
  p_code_hmac bytea,
  p_address_hmac text,
  p_session_secret_hash text,
  p_ip_hmac text,
  p_session_ttl interval,
  p_signups_per_ip_day integer,
  p_budget_limit_micros numeric,
  p_budget_currency text,
  p_ticket_hash text,
  p_browser_hash text
) RETURNS TABLE(session_id uuid, org_id uuid, user_id uuid, person_id uuid, created boolean,
                expires_at timestamptz, second_step text, ticket_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  t timestamptz;
  d date;
  v_wrong integer;
  v_token text;
  v_left bytea;
  v_tries smallint;
  v_same boolean;
  v_tries_lock integer := 0;
  -- §2.2: compared when there is nothing to compare with, so that no row costs one compare too.
  -- Kept on purpose: PL/pgSQL evaluates every assignment (p_code_hmac is a parameter, so the
  -- comparison cannot be folded away), 32 bytes against 32 bytes, as the UPDATE's own compare.
  -- The result is never read and changes nothing.
  c_dummy CONSTANT bytea := '\x0000000000000000000000000000000000000000000000000000000000000000';
  c_wrong_per_day CONSTANT integer := 10;
BEGIN
  IF (p_email IS NOT NULL AND octet_length(p_code_hmac) = 32 AND p_address_hmac ~ '^[0-9a-f]{64}$'
      AND p_session_secret_hash ~ '^[0-9a-f]{64}$' AND p_ip_hmac ~ '^[0-9a-f]{64}$'
      AND p_session_ttl > interval '0' AND p_session_ttl <= interval '8 hours'
      AND p_signups_per_ip_day BETWEEN 0 AND 100000
      AND p_budget_limit_micros >= 0 AND p_budget_limit_micros = trunc(p_budget_limit_micros)
      AND p_budget_limit_micros <= 9223372036854775807
      AND p_budget_currency ~ '^[A-Z]{3}$') IS NOT TRUE THEN
    RAISE EXCEPTION 'verify_sign_in_code: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'verify_sign_in_code: run it in READ COMMITTED'
      USING ERRCODE = 'feature_not_supported';
  END IF;

  -- The address' code attempts run one at a time, so the daily count is read and written without
  -- a race (parallel guesses queue here, then on the row). Keyed on the address HMAC, the key of
  -- the daily count. The wait is bounded as in create_magic_link (40 tries, 50 ms apart): a call
  -- that cannot have the lock in time gets the same empty answer and counts nothing.
  WHILE NOT pg_try_advisory_xact_lock(hashtextextended('sign_in_code:' || p_address_hmac, 0)) LOOP
    v_tries_lock := v_tries_lock + 1;
    IF v_tries_lock > 40 THEN
      v_same := p_code_hmac = c_dummy;
      RETURN;
    END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  t := clock_timestamp();
  d := (timezone('UTC', t))::date;
  SELECT w.wrong INTO v_wrong FROM public.sign_in_code_wrong w
    WHERE w.address_hmac = p_address_hmac AND w.day = d;
  IF coalesce(v_wrong, 0) >= c_wrong_per_day THEN
    v_same := p_code_hmac = c_dummy;
    RETURN;
  END IF;

  -- §2.2, the one statement: a wrong code counts, the fifth voids it, a right one is taken.
  UPDATE public.magic_link_tokens m
    SET code_attempts = m.code_attempts + (m.code_hmac IS DISTINCT FROM p_code_hmac)::int,
        code_hmac = CASE WHEN m.code_hmac = p_code_hmac OR m.code_attempts + 1 >= 5 THEN NULL
                         ELSE m.code_hmac END
    WHERE m.email = p_email AND m.consumed_at IS NULL AND m.expires_at > t
      AND m.code_hmac IS NOT NULL AND m.code_attempts < 5 AND m.identity_provider IS NULL
    RETURNING m.token_hash, m.code_hmac, m.code_attempts INTO v_token, v_left, v_tries;
  IF v_token IS NULL THEN
    v_same := p_code_hmac = c_dummy;
    RETURN;
  END IF;
  -- Right: the code is gone and fewer than five tries were wrong. Wrong: either it is still
  -- there, or this was the fifth wrong try.
  IF v_left IS NOT NULL OR v_tries >= 5 THEN
    INSERT INTO public.sign_in_code_wrong AS w (address_hmac, day, wrong)
      VALUES (p_address_hmac, d, 1)
      ON CONFLICT (address_hmac, day) DO UPDATE SET wrong = least(w.wrong + 1, c_wrong_per_day);
    RETURN;
  END IF;
  -- The link's own sign-in, in this transaction, on the row this statement holds locked.
  -- ADR-041: the first step of this release, a session or a ticket (sign_in_core).
  RETURN QUERY SELECT s.session_id, s.org_id, s.user_id, s.person_id, s.created, s.expires_at,
                      s.second_step, s.ticket_id
    FROM public.sign_in_core(v_token, p_session_secret_hash, p_ip_hmac, p_session_ttl,
           p_signups_per_ip_day, p_budget_limit_micros, p_budget_currency, NULL,
           coalesce(p_ticket_hash, ''), coalesce(p_browser_hash, '')) s;
END
$$;
--> statement-breakpoint
DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['two_step_db_step()', 'two_step_required_for(uuid)',
    'two_step_event(uuid, text, timestamptz)', 'two_step_revoke_sessions(uuid, uuid, timestamptz)',
    'two_step_claim(uuid, bigint, integer, timestamptz)', 'two_step_count(text, uuid, timestamptz)',
    'sign_in_core(text, text, text, interval, integer, numeric, text, text, text, text)',
    'two_step_session(uuid, text)', 'two_step_enable(uuid, bytea, bigint, bytea[], text, timestamptz)', 'two_step_link_identity(uuid, text, text, timestamptz)',
    'two_step_operator_reset(uuid)', 'two_step_housekeeping()',
    'sign_in_first_step(text, text, text, interval, integer, numeric, text, text, text, text)',
    'second_step_try(text, text, text, text)',
    'second_step_finish(uuid, text, text, bigint, integer, text, text, interval)',
    'two_step_code_try(uuid, text, text)',
    'two_step_begin(uuid, text, bytea, text, bigint, integer)',
    'two_step_confirm(uuid, text, text, bytea, bigint, bytea[], text)',
    'second_step_setup_ticket(text, text, bytea, text)',
    'second_step_setup_person(text, text)',
    'second_step_confirm_ticket(uuid, text, text, bytea, bigint, bytea[], text, text, text, interval)',
    'two_step_disable(uuid, text, bigint, integer)',
    'two_step_new_recovery_codes(uuid, text, bigint, integer, bytea[], text)',
    'two_step_status(uuid, text)',
    'two_step_set_required(uuid, text, boolean, bigint, integer)',
    'verify_sign_in_code_first_step(text, bytea, text, text, text, interval, integer, numeric, text, text, text)'] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
  END LOOP;
  -- The auth role calls the route functions only; the helpers above them are internal.
  FOREACH f IN ARRAY ARRAY[
    'sign_in_first_step(text, text, text, interval, integer, numeric, text, text, text, text)',
    'second_step_try(text, text, text, text)',
    'second_step_finish(uuid, text, text, bigint, integer, text, text, interval)',
    'two_step_code_try(uuid, text, text)',
    'two_step_begin(uuid, text, bytea, text, bigint, integer)',
    'two_step_confirm(uuid, text, text, bytea, bigint, bytea[], text)',
    'second_step_setup_ticket(text, text, bytea, text)',
    'second_step_setup_person(text, text)',
    'second_step_confirm_ticket(uuid, text, text, bytea, bigint, bytea[], text, text, text, interval)',
    'two_step_disable(uuid, text, bigint, integer)',
    'two_step_new_recovery_codes(uuid, text, bigint, integer, bytea[], text)',
    'two_step_status(uuid, text)',
    'two_step_set_required(uuid, text, boolean, bigint, integer)',
    'verify_sign_in_code_first_step(text, bytea, text, text, text, interval, integer, numeric, text, text, text)'] LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO levyrail_auth', f);
  END LOOP;
END
$$;
--> statement-breakpoint
-- erasure_apply: the last body of 0179, one addition (ADR-041 §3 "Erasure"). Same signature,
-- owner, SECURITY DEFINER, search_path; CREATE OR REPLACE keeps the grants.
CREATE OR REPLACE FUNCTION erasure_apply(p_person uuid, p_orgs uuid[], p_by text, p_reason text, p_counts jsonb)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  at timestamptz := clock_timestamp();
  was_org text := current_setting('app.org_id', true);
  mail text;
  req uuid := gen_random_uuid();
  o uuid;
  k uuid;
  r record;
  n bigint;
  c jsonb := '{}'::jsonb;
  keys bigint := 0;
  shredded bigint := 0;
BEGIN
  SELECT p.email INTO STRICT mail FROM public.people p WHERE p.id = p_person;

  -- Credentials and sign-in material.
  FOREACH o IN ARRAY p_orgs LOOP
    PERFORM set_config('app.org_id', o::text, true);
    FOR k IN SELECT a.id FROM public.api_keys a WHERE a.org_id = o AND a.revoked_at IS NULL ORDER BY a.id LOOP
      IF public.revoke_api_key(k, at) <> 'revoked' THEN
        RAISE EXCEPTION 'erase_account: key % was not revoked', k USING ERRCODE = 'internal_error';
      END IF;
      keys := keys + 1;
    END LOOP;
  END LOOP;
  c := c || jsonb_build_object('api_keys_revoked', keys);
  -- 0072 (ADR-011 §2.9): the orgs' OAuth flows, the
  -- person's provider identities, and with the tokens of the address also the one-time tokens
  -- that carry one of those identities (their address can be another one, §2.3 rule 1).
  DELETE FROM public.oauth_flows f WHERE f.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('oauth_flows_deleted', n);
  DELETE FROM public.sessions s WHERE s.org_id = ANY (p_orgs) OR s.person_id = p_person;
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('sessions_deleted', n);
  -- 0206 (ADR-041 §3 "Erasure"): the person's second sign-in step (its recovery codes go by the
  -- cascade), the sign-in tickets of the person and of the orgs, the try counters that hold the
  -- person's id and the person's mail rows. The counters and the mails are not counted: a try can
  -- add one between the two passes.
  DELETE FROM public.second_step_tickets t WHERE t.person_id = p_person OR t.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('second_step_tickets_deleted', n);
  DELETE FROM public.person_second_steps x WHERE x.person_id = p_person;
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('person_second_steps_deleted', n);
  DELETE FROM public.rate_limit_buckets b
    WHERE b.bucket IN ('second_step:' || p_person, 'second_step_session:' || p_person,
                       'second_step_confirm:' || p_person);
  DELETE FROM public.second_step_mails m WHERE m.person_id = p_person;
  DELETE FROM public.magic_link_tokens m
    WHERE m.email = mail
       OR (m.identity_provider, m.identity_subject) IN
          (SELECT i.provider, i.subject FROM public.user_identities i WHERE i.person_id = p_person);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('magic_links_deleted', n);
  DELETE FROM public.user_identities i WHERE i.person_id = p_person;
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('user_identities_deleted', n);
  -- 0077 (f2 §3, §5): the orgs' chat messages (a destination is a chat id or an address) and
  -- the prompts, before the identities they refer to.
  DELETE FROM public.chat_deliveries d WHERE d.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('chat_deliveries_deleted', n);
  DELETE FROM public.approval_prompts p WHERE p.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('approval_prompts_deleted', n);
  -- 0074 (f2 §2): the orgs' linked chat accounts (handle and chat id are personal data) and
  -- their open link codes.
  DELETE FROM public.chat_link_codes l WHERE l.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('chat_link_codes_deleted', n);
  DELETE FROM public.chat_identities i WHERE i.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('chat_identities_deleted', n);
  -- 0075 (f2 §5): where the orgs' alerts went and the addresses they verified.
  DELETE FROM public.notification_destinations d WHERE d.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('notification_destinations_deleted', n);
  DELETE FROM public.email_checks e WHERE e.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('email_checks_deleted', n);
  -- 0079 (F3 §3): the orgs' report branding (a name, a logo address and a footer the agency wrote).
  DELETE FROM public.report_branding b WHERE b.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('report_branding_deleted', n);

  -- Mutable content that needs no marker: stored responses go, a wallet is closed (its key
  -- stays, ADR-010 §2.9).
  DELETE FROM public.idempotency_keys i WHERE i.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('idempotency_keys_deleted', n);
  DELETE FROM public.connector_secrets s WHERE s.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('connector_secrets_deleted', n);
  -- 0104 (issue #130): the sealed WordPress credentials of the orgs' sites.
  DELETE FROM public.cms_site_secrets s WHERE s.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('cms_site_secrets_deleted', n);
  -- 0087 (f2 §6): the bot tokens of the orgs' Slack installations.
  DELETE FROM public.slack_installation_secrets s WHERE s.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('slack_installation_secrets_deleted', n);
  UPDATE public.wallet_limits w
    SET max_per_payment = 0, max_per_day = 0, max_per_month = 0, allowed_recipients = '{}'::text[],
        updated_at = at
    WHERE w.org_id = ANY (p_orgs)
      AND (w.max_per_payment, w.max_per_day, w.max_per_month, w.allowed_recipients)
          IS DISTINCT FROM (0::numeric, 0::numeric, 0::numeric, '{}'::text[]);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('wallet_limits_closed', n);

  -- The record and the markers, then the content of the ledgers.
  INSERT INTO public.erasure_requests (id, person_id, org_ids, email_sha256, requested_by, reason, counts)
    VALUES (req, p_person, p_orgs, encode(sha256(convert_to(mail, 'UTF8')), 'hex'), p_by, p_reason, p_counts);
  INSERT INTO public.org_content_erasures (org_id, erased_at, erasure_request_id)
    SELECT x, at, req FROM unnest(p_orgs) AS x ORDER BY x;
  FOR r IN SELECT t.tbl, sum(t.rows)::bigint AS rows
             FROM unnest(p_orgs) AS x, LATERAL public.erasure_redact(x) AS t GROUP BY t.tbl ORDER BY t.tbl LOOP
    c := c || jsonb_build_object('content:' || r.tbl, r.rows);
  END LOOP;

  PERFORM set_config('levyrail.erasure', 'on', true);
  UPDATE public.webhook_endpoints w SET url = 'https://erased.invalid/' || w.id::text, active = false
    WHERE w.org_id = ANY (p_orgs)
      AND (w.active OR w.url <> 'https://erased.invalid/' || w.id::text);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('webhook_endpoints_closed', n);
  UPDATE public.connector_accounts a
    SET label = 'erased',
        host = public.connector_erased_host(a.provider, a.id, a.host),
        revoked_at = coalesce(a.revoked_at, at),
        revoked_by_user_id = coalesce(a.revoked_by_user_id, a.created_by_user_id)
    WHERE a.org_id = ANY (p_orgs)
      AND (a.revoked_at IS NULL OR a.label <> 'erased'
           OR a.host IS DISTINCT FROM public.connector_erased_host(a.provider, a.id, a.host));
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('connector_accounts_closed', n);
  -- 0087: the installations are revoked and the workspace id goes (it names a customer).
  UPDATE public.slack_installations i
    SET team_id = public.slack_erased_team(i.id),
        revoked_at = coalesce(i.revoked_at, at),
        revoked_by_user_id = coalesce(i.revoked_by_user_id, i.installed_by_user_id)
    WHERE i.org_id = ANY (p_orgs)
      AND (i.revoked_at IS NULL OR i.team_id <> public.slack_erased_team(i.id));
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('slack_installations_closed', n);
  -- 0122 (ADR-023 §6): the orgs' anchor leaves and their salts, before their signatures.
  DELETE FROM public.receipt_anchor_leaves l WHERE l.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('receipt_anchor_leaves_deleted', n);
  -- 0179 (ADR-023 §2.1 and §6, ADR-032 §3.9): the orgs' verification leaves and their salts (and,
  -- by the leaves' own trigger, their slots); the verification signatures stay.
  DELETE FROM public.verification_anchor_leaves l WHERE l.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('verification_anchor_leaves_deleted', n);
  -- 0151 (ADR-032 §3.9): what the orgs' verifications held of the caller's content, the payload
  -- and the caller's own ids; the hashes, verdicts and links stay.
  UPDATE public.verifications v
    SET payload = CASE WHEN v.payload IS NULL THEN NULL ELSE '{"erased":true}'::jsonb END,
        external = CASE WHEN v.external IS NULL THEN NULL ELSE '{"erased":true}'::jsonb END
    WHERE v.org_id = ANY (p_orgs)
      AND (v.payload IS DISTINCT FROM CASE WHEN v.payload IS NULL THEN NULL ELSE '{"erased":true}'::jsonb END
           OR v.external IS DISTINCT FROM CASE WHEN v.external IS NULL THEN NULL ELSE '{"erased":true}'::jsonb END);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('verifications_redacted', n);
  -- ADR-034 §3: the clients' addresses, link tokens and payload hashes of confirmations.
  c := c || public.confirmation_erase(p_orgs);
  -- 0128 (ADR-027 §2.7): the orgs' audit export records.
  DELETE FROM public.report_export_events x WHERE x.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('report_export_events_deleted', n);
  -- 0114 (ADR-018a §2.8): the orgs' receipt signatures.
  DELETE FROM public.receipt_signatures s WHERE s.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('receipt_signatures_deleted', n);
  PERFORM set_config('levyrail.erasure', 'off', true);

  -- The vault: every subject key of the orgs is destroyed (a legal hold was refused before).
  FOREACH o IN ARRAY p_orgs LOOP
    PERFORM set_config('app.org_id', o::text, true);
    FOR k IN SELECT s.id FROM public.pii_subject_keys s
              WHERE s.org_id = o AND s.wrapped_dek IS NOT NULL ORDER BY s.id LOOP
      IF public.shred_pii_subject(k, p_by, p_reason, at) <> 'shredded' THEN
        RAISE EXCEPTION 'erase_account: subject key % was not shredded', k USING ERRCODE = 'internal_error';
      END IF;
      shredded := shredded + 1;
    END LOOP;
  END LOOP;
  PERFORM set_config('app.org_id', coalesce(was_org, ''), true);
  c := c || jsonb_build_object('pii_subjects_shredded', shredded);

  -- Identity.
  UPDATE public.people p SET email = 'erased+' || p.id::text || '@erased.invalid', deleted_at = at
    WHERE p.id = p_person;
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('people', n);
  UPDATE public.organizations g SET name = 'Erased account' WHERE g.id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('organizations', n);
  RETURN c;
END
$$;
--> statement-breakpoint
-- The hourly housekeeping (0166's body) also clears the second step's leftovers.
CREATE OR REPLACE FUNCTION auth_housekeeping()
RETURNS TABLE (magic_link_tokens bigint, rate_limit_buckets bigint, sessions bigint, auth_events bigint,
  oauth_flows bigint, chat_link_codes bigint, email_checks bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  t timestamptz := pg_catalog.clock_timestamp();
  n_tokens bigint;
  n_buckets bigint;
  n_sessions bigint;
  n_events bigint;
  n_flows bigint;
  n_codes bigint;
  n_checks bigint;
BEGIN
  -- ADR-041 §3 (0206): pending secrets past 15 minutes, tickets past a day. Not counted in the
  -- result, whose columns every caller reads.
  PERFORM public.two_step_housekeeping();
  WITH old AS (
    SELECT m.id FROM public.magic_link_tokens m
    WHERE m.expires_at < t - interval '24 hours'
    ORDER BY m.expires_at LIMIT 10000 FOR UPDATE SKIP LOCKED
  ), gone AS (
    DELETE FROM public.magic_link_tokens m USING old WHERE m.id = old.id RETURNING 1
  ) SELECT count(*) INTO n_tokens FROM gone;

  -- No window is longer than a day (CHECK of 0029): the first condition is the index's, the
  -- second is the rule.
  WITH old AS (
    SELECT b.bucket, b.window_seconds, b.window_start FROM public.rate_limit_buckets b
    WHERE b.window_start < t - interval '24 hours'
      AND b.window_start + pg_catalog.make_interval(secs => b.window_seconds) < t - interval '24 hours'
    ORDER BY b.window_start LIMIT 10000 FOR UPDATE SKIP LOCKED
  ), gone AS (
    DELETE FROM public.rate_limit_buckets b USING old
    WHERE b.bucket = old.bucket AND b.window_seconds = old.window_seconds
      AND b.window_start = old.window_start
    RETURNING 1
  ) SELECT count(*) INTO n_buckets FROM gone;

  WITH old AS (
    SELECT s.id FROM public.sessions s
    WHERE least(s.expires_at, coalesce(s.revoked_at, s.expires_at)) < t - interval '2160 hours'
    ORDER BY s.expires_at LIMIT 10000 FOR UPDATE SKIP LOCKED
  ), gone AS (
    DELETE FROM public.sessions s USING old WHERE s.id = old.id RETURNING 1
  ) SELECT count(*) INTO n_sessions FROM gone;

  WITH old AS (
    SELECT e.id FROM public.auth_events e
    WHERE e.occurred_at < t - interval '2160 hours'
    ORDER BY e.occurred_at LIMIT 10000 FOR UPDATE SKIP LOCKED
  ), gone AS (
    DELETE FROM public.auth_events e USING old WHERE e.id = old.id RETURNING 1
  ) SELECT count(*) INTO n_events FROM gone;

  -- Every purpose (login, connect, slack_install), consumed or not: a state lives ten minutes.
  WITH old AS (
    SELECT f.id FROM public.oauth_flows f
    WHERE f.expires_at < t - interval '24 hours'
    ORDER BY f.expires_at LIMIT 10000 FOR UPDATE SKIP LOCKED
  ), gone AS (
    DELETE FROM public.oauth_flows f USING old WHERE f.id = old.id RETURNING 1
  ) SELECT count(*) INTO n_flows FROM gone;

  -- A link code lives at most ten minutes and works once: used or not, the row has no reader a day
  -- after its expiry.
  WITH old AS (
    SELECT l.id FROM public.chat_link_codes l
    WHERE l.expires_at < t - interval '24 hours'
    ORDER BY l.expires_at LIMIT 10000 FOR UPDATE SKIP LOCKED
  ), gone AS (
    DELETE FROM public.chat_link_codes l USING old WHERE l.id = old.id RETURNING 1
  ) SELECT count(*) INTO n_codes FROM gone;

  -- Only checks that were never used. A used row is the proof set_notification_settings (0075)
  -- reads for every saved e-mail destination: it stays until the erasure of the account. The
  -- second condition on used_at repeats the rule at the delete, in case the row was confirmed
  -- between the two (it cannot be after expiry, but the delete must not depend on that).
  WITH old AS (
    SELECT c.id FROM public.email_checks c
    WHERE c.used_at IS NULL AND c.expires_at < t - interval '24 hours'
    ORDER BY c.expires_at LIMIT 10000 FOR UPDATE SKIP LOCKED
  ), gone AS (
    DELETE FROM public.email_checks c USING old WHERE c.id = old.id AND c.used_at IS NULL RETURNING 1
  ) SELECT count(*) INTO n_checks FROM gone;

  -- 0166 (ADR-005b §4): a day's wrong-code counts have no reader once the day is over. Not
  -- counted, as the WooCommerce sweep: the answer's columns stay as in 0099.
  DELETE FROM public.sign_in_code_wrong w
    WHERE w.day < (pg_catalog.timezone('UTC', t))::date;

  -- A WooCommerce store's pending key (0143) lives ten minutes: older ones go with their flows.
  -- Not counted: the answer's columns stay as in 0099.
  PERFORM public.woocommerce_purge_pending();

  RETURN QUERY SELECT n_tokens, n_buckets, n_sessions, n_events, n_flows, n_codes, n_checks;
END

$$;

