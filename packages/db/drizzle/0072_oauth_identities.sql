CREATE TABLE "oauth_flows" (
	"id" uuid PRIMARY KEY NOT NULL,
	"purpose" text NOT NULL,
	"provider" text NOT NULL,
	"state_hash" text NOT NULL,
	"ip_hmac" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"org_id" uuid,
	"user_id" uuid,
	"session_id" uuid,
	"host" text,
	CONSTRAINT "oauth_flows_state_hash_unique" UNIQUE("state_hash"),
	CONSTRAINT "oauth_flows_state_hash_sha256" CHECK ("oauth_flows"."state_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "oauth_flows_ip_hmac_sha256" CHECK ("oauth_flows"."ip_hmac" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "oauth_flows_purpose" CHECK (("oauth_flows"."purpose" = 'login' AND "oauth_flows"."provider" IN ('google', 'github') AND "oauth_flows"."org_id" IS NULL AND "oauth_flows"."user_id" IS NULL AND "oauth_flows"."session_id" IS NULL AND "oauth_flows"."host" IS NULL) OR ("oauth_flows"."purpose" = 'connect' AND "oauth_flows"."provider" IN ('notion', 'shopify') AND "oauth_flows"."org_id" IS NOT NULL AND "oauth_flows"."user_id" IS NOT NULL AND "oauth_flows"."session_id" IS NOT NULL AND CASE "oauth_flows"."provider" WHEN 'shopify' THEN "oauth_flows"."host" IS NOT NULL AND "oauth_flows"."host" ~ '^[a-z0-9][a-z0-9-]{0,59}\.myshopify\.com$' ELSE "oauth_flows"."host" IS NULL END)),
	CONSTRAINT "oauth_flows_times" CHECK ("oauth_flows"."expires_at" > "oauth_flows"."created_at" AND "oauth_flows"."expires_at" <= "oauth_flows"."created_at" + interval '10 minutes' AND ("oauth_flows"."consumed_at" IS NULL OR "oauth_flows"."consumed_at" >= "oauth_flows"."created_at"))
);
--> statement-breakpoint
CREATE TABLE "user_identities" (
	"id" uuid PRIMARY KEY NOT NULL,
	"person_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"subject" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"last_used_at" timestamp with time zone NOT NULL,
	CONSTRAINT "user_identities_provider_subject_key" UNIQUE("provider","subject"),
	CONSTRAINT "user_identities_person_provider_key" UNIQUE("person_id","provider"),
	CONSTRAINT "user_identities_shape" CHECK ("user_identities"."provider" IN ('google', 'github') AND "user_identities"."subject" ~ '^[!-~]{1,255}$' AND "user_identities"."last_used_at" >= "user_identities"."created_at")
);
--> statement-breakpoint
ALTER TABLE "magic_link_tokens" ADD COLUMN "identity_provider" text;--> statement-breakpoint
ALTER TABLE "magic_link_tokens" ADD COLUMN "identity_subject" text;--> statement-breakpoint
ALTER TABLE "magic_link_tokens" ADD COLUMN "binding_hash" text;--> statement-breakpoint
ALTER TABLE "oauth_flows" ADD CONSTRAINT "oauth_flows_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_flows" ADD CONSTRAINT "oauth_flows_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_flows" ADD CONSTRAINT "oauth_flows_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_identities" ADD CONSTRAINT "user_identities_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "oauth_flows_org_idx" ON "oauth_flows" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "oauth_flows_expires_idx" ON "oauth_flows" USING btree ("expires_at");--> statement-breakpoint
ALTER TABLE "magic_link_tokens" ADD CONSTRAINT "magic_link_tokens_identity" CHECK (("magic_link_tokens"."identity_provider" IS NULL AND "magic_link_tokens"."identity_subject" IS NULL AND "magic_link_tokens"."binding_hash" IS NULL) OR ("magic_link_tokens"."identity_provider" IN ('google', 'github') AND "magic_link_tokens"."identity_subject" ~ '^[!-~]{1,255}$' AND "magic_link_tokens"."binding_hash" ~ '^[0-9a-f]{64}$' AND "magic_link_tokens"."expires_at" <= "magic_link_tokens"."created_at" + interval '60 seconds'));
--> statement-breakpoint
-- ADR-011 slice 2 (OAuth sign-in at the database; §2.1 to §2.4, §2.9). Above this line: what
-- drizzle generated from schema.ts. Below: privileges, the functions and the erasure.
-- * oauth_flows, user_identities: row-level security on, no policy, no grant to any runtime role
--   (as sessions, 0030): only the SECURITY DEFINER functions below touch them. The connect
--   columns of oauth_flows are for slice 6; this migration writes login rows only.
-- * oauth_begin_login / oauth_complete_login: levyrail_auth only (ADR-005a). complete consumes
--   the flow with the one UPDATE of ADR-011 §2.1 (a state works once, also under concurrent
--   callbacks; a flow of another provider is not matched and so not consumed), refuses the
--   second subject of §2.3, and stores the 60-second one-time token with the pending identity
--   and the hash of the browser binding. It makes no person and no session.
-- * sign_in_with_magic_link gains p_binding_hash (so: DROP and CREATE, grants again). Its body
--   is that of 0043 plus the three marked blocks. A token without an identity ignores the
--   argument and behaves as before.
-- * consume_magic_link never returns a token that carries an identity (it knows no binding).
-- * create_magic_link counts e-mailed links only: provider sign-ins of an address do not use up
--   its three links per hour.
-- * erasure_apply (body of 0068) also deletes the orgs' flows and the person's identities.
-- Not here: deleting flows 24 hours after expiry (the retention job; it must come before slice 6
-- writes connect rows, whose session_id would otherwise block the deletion of old sessions).
REVOKE ALL ON "oauth_flows", "user_identities" FROM PUBLIC;
--> statement-breakpoint
ALTER TABLE "oauth_flows" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "user_identities" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE FUNCTION oauth_begin_login(p_provider text, p_state_hash text, p_ip_hmac text, p_ttl interval)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  t timestamptz := clock_timestamp();
BEGIN
  IF (p_provider IN ('google', 'github') AND p_state_hash ~ '^[0-9a-f]{64}$'
      AND p_ip_hmac ~ '^[0-9a-f]{64}$'
      AND p_ttl > interval '0' AND p_ttl <= interval '10 minutes') IS NOT TRUE THEN
    RAISE EXCEPTION 'oauth_begin_login: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  INSERT INTO public.oauth_flows (id, purpose, provider, state_hash, ip_hmac, created_at, expires_at)
    VALUES (gen_random_uuid(), 'login', p_provider, p_state_hash, p_ip_hmac, t, t + p_ttl);
END
$$;
--> statement-breakpoint
CREATE FUNCTION oauth_complete_login(
  p_state_hash text,
  p_provider text,
  p_subject text,
  p_email text,
  p_token_hash text,
  p_binding_hash text,
  p_ip_hmac text,
  p_token_ttl interval
) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_flow uuid;
  t timestamptz;
BEGIN
  IF (p_state_hash ~ '^[0-9a-f]{64}$' AND p_provider IN ('google', 'github')
      AND p_subject ~ '^[!-~]{1,255}$' AND p_email IS NOT NULL
      AND p_token_hash ~ '^[0-9a-f]{64}$' AND p_binding_hash ~ '^[0-9a-f]{64}$'
      AND p_ip_hmac ~ '^[0-9a-f]{64}$'
      AND p_token_ttl > interval '0' AND p_token_ttl <= interval '60 seconds') IS NOT TRUE THEN
    RAISE EXCEPTION 'oauth_complete_login: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'oauth_complete_login: run it in READ COMMITTED'
      USING ERRCODE = 'feature_not_supported';
  END IF;

  -- A state works once, also under concurrent callbacks: exactly one UPDATE sees consumed_at
  -- IS NULL. Unknown, expired, used, a connect flow and the flow of another provider: no row.
  UPDATE public.oauth_flows f SET consumed_at = clock_timestamp()
    WHERE f.state_hash = p_state_hash AND f.purpose = 'login' AND f.provider = p_provider
      AND f.consumed_at IS NULL AND f.expires_at > clock_timestamp()
    RETURNING f.id INTO v_flow;
  IF v_flow IS NULL THEN
    RETURN 'flow_invalid';
  END IF;

  -- ADR-011 §2.3: an unknown subject whose verified address is that of a person who already has
  -- an identity of this provider is refused. The flow stays consumed; nothing else is written.
  IF NOT EXISTS (SELECT 1 FROM public.user_identities i
                  WHERE i.provider = p_provider AND i.subject = p_subject)
     AND EXISTS (SELECT 1 FROM public.people p
                   JOIN public.user_identities i ON i.person_id = p.id
                  WHERE p.email = p_email AND i.provider = p_provider) THEN
    RETURN 'identity_conflict';
  END IF;

  -- The address is checked by the table (normalised form, as for a magic link): a refusal there
  -- rolls this statement back, the flow included.
  t := clock_timestamp();
  INSERT INTO public.magic_link_tokens (id, email, token_hash, ip_hmac, created_at, expires_at,
                                        identity_provider, identity_subject, binding_hash)
    VALUES (gen_random_uuid(), p_email, p_token_hash, p_ip_hmac, t, t + p_token_ttl,
            p_provider, p_subject, p_binding_hash);
  RETURN 'minted';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION oauth_begin_login(text, text, text, interval),
  oauth_complete_login(text, text, text, text, text, text, text, interval) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION oauth_begin_login(text, text, text, interval),
  oauth_complete_login(text, text, text, text, text, text, text, interval) TO levyrail_auth;
--> statement-breakpoint
DROP FUNCTION sign_in_with_magic_link(text, text, text, interval, integer, numeric, text);
--> statement-breakpoint
CREATE FUNCTION sign_in_with_magic_link(
  p_token_hash text,
  p_session_secret_hash text,
  p_ip_hmac text,
  p_session_ttl interval,
  p_signups_per_ip_day integer,
  p_budget_limit_micros numeric,
  p_budget_currency text,
  p_binding_hash text DEFAULT NULL
) RETURNS TABLE(session_id uuid, org_id uuid, user_id uuid, person_id uuid, created boolean,
                expires_at timestamptz)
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
      AND (p_binding_hash IS NULL OR p_binding_hash ~ '^[0-9a-f]{64}$')) IS NOT TRUE THEN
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
    UPDATE public.user_identities i SET last_used_at = greatest(i.last_used_at, clock_timestamp())
      WHERE i.provider = v_idp AND i.subject = v_subject
      RETURNING i.person_id INTO v_known;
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
    INSERT INTO public.organizations (id, kind, parent_org_id, name)
      VALUES (v_account, 'platform', NULL, v_local || '''s account');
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
  INSERT INTO public.sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
    VALUES (v_session, v_org, v_user, v_person, p_session_secret_hash, p_ip_hmac, t, t + p_session_ttl);
  INSERT INTO public.auth_events (id, org_id, kind, user_id, occurred_at)
    VALUES (gen_random_uuid(), v_org, 'signed_in', v_user, t);
  UPDATE public.people p SET last_sign_in_at = t WHERE p.id = v_person;
  RETURN QUERY SELECT v_session, v_org, v_user, v_person, v_created, t + p_session_ttl;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION sign_in_with_magic_link(text, text, text, interval, integer, numeric, text, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION sign_in_with_magic_link(text, text, text, interval, integer, numeric, text, text) TO levyrail_auth;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION consume_magic_link(p_token_hash text) RETURNS TABLE(email text)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  UPDATE public.magic_link_tokens m SET consumed_at = clock_timestamp()
  WHERE m.token_hash = p_token_hash AND m.consumed_at IS NULL AND m.expires_at > clock_timestamp()
    AND m.identity_provider IS NULL
  RETURNING m.email
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION create_magic_link(p_email text, p_token_hash text, p_ip_hmac text, p_ttl interval, p_max_live integer)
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
    WHERE m.email = p_email AND m.created_at > t - interval '24 hours'
      AND m.identity_provider IS NULL;
  IF live >= p_max_live OR last_hour >= 3 OR last_day >= 10 THEN
    RETURN false;
  END IF;
  INSERT INTO public.magic_link_tokens (id, email, token_hash, ip_hmac, created_at, expires_at)
    VALUES (gen_random_uuid(), p_email, p_token_hash, p_ip_hmac, t, t + p_ttl);
  RETURN true;
END
$$;
--> statement-breakpoint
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
  -- 0072 (ADR-011 §2.9): the orgs' OAuth flows (before the sessions they point to), the
  -- person's provider identities, and with the tokens of the address also the one-time tokens
  -- that carry one of those identities (their address can be another one, §2.3 rule 1).
  DELETE FROM public.oauth_flows f WHERE f.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('oauth_flows_deleted', n);
  DELETE FROM public.sessions s WHERE s.org_id = ANY (p_orgs) OR s.person_id = p_person;
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('sessions_deleted', n);
  DELETE FROM public.magic_link_tokens m
    WHERE m.email = mail
       OR (m.identity_provider, m.identity_subject) IN
          (SELECT i.provider, i.subject FROM public.user_identities i WHERE i.person_id = p_person);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('magic_links_deleted', n);
  DELETE FROM public.user_identities i WHERE i.person_id = p_person;
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('user_identities_deleted', n);

  -- Mutable content that needs no marker: stored responses go, a wallet is closed (its key
  -- stays, ADR-010 §2.9).
  DELETE FROM public.idempotency_keys i WHERE i.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('idempotency_keys_deleted', n);
  DELETE FROM public.connector_secrets s WHERE s.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('connector_secrets_deleted', n);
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
        host = CASE WHEN a.host IS NULL THEN NULL ELSE 'erased-' || a.id::text || '.myshopify.com' END,
        revoked_at = coalesce(a.revoked_at, at),
        revoked_by_user_id = coalesce(a.revoked_by_user_id, a.created_by_user_id)
    WHERE a.org_id = ANY (p_orgs)
      AND (a.revoked_at IS NULL OR a.label <> 'erased'
           OR a.host IS DISTINCT FROM (CASE WHEN a.host IS NULL THEN NULL
                                            ELSE 'erased-' || a.id::text || '.myshopify.com' END));
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('connector_accounts_closed', n);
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
