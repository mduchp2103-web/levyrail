-- ADR-022 PR 2b (§4 "reserve a place", §2.7 hardening, §5 items 7a and 8): plan_reservations and
-- its only writer, reserve_plan. Not a payment: nothing is charged and nothing is promised.
-- * plan_reservations is global, not tenant data (a deliberate exception to rule 2's tenant-scope
--   form, §2.7): row-level security on, no policy and no grant to any runtime role, so the app,
--   worker, auth and ops roles can neither read nor write it. No IP address, user agent or other
--   header column exists. Rows are kept 12 months from created_at (the operator's retention step).
-- * reserve_plan(email, plan, clients, consent, consent_text_version) validates everything itself
--   and inserts once per (email, plan): the first row's clients, version and consented_at stay, and
--   it returns nothing, so its caller cannot tell a new address from a known one. consented_at is
--   the database clock, never the request's. A known (email, plan) is rewritten with its own values
--   (ON CONFLICT DO UPDATE, no column changes) rather than skipped, so both paths write a row and
--   commit with a WAL flush: with DO NOTHING a known address commits read-only, measurably faster
--   than a new one, which would tell an anonymous caller whether the address is there (ADR-022 §4).
CREATE TABLE "plan_reservations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"email" text NOT NULL,
	"plan" text NOT NULL,
	"clients" integer NOT NULL,
	"consent_text_version" text NOT NULL,
	"consented_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "plan_reservations_email_plan_key" UNIQUE("email","plan"),
	CONSTRAINT "plan_reservations_email_format" CHECK ("plan_reservations"."email" = lower(btrim("plan_reservations"."email")) AND octet_length("plan_reservations"."email") BETWEEN 3 AND 254 AND "plan_reservations"."email" ~ '^[^@[:space:]]+@[^@[:space:]]+$' AND "plan_reservations"."email" !~ '[[:cntrl:]\u0085\u00A0\u1680\u180E\u2000-\u200F\u2028-\u202F\u205F\u2060\u3000\uFEFF]'),
	CONSTRAINT "plan_reservations_email_lower" CHECK ("plan_reservations"."email" = lower("plan_reservations"."email")),
	CONSTRAINT "plan_reservations_email_nfc" CHECK ("plan_reservations"."email" IS NFC NORMALIZED),
	CONSTRAINT "plan_reservations_plan_known" CHECK ("plan_reservations"."plan" IN ('plan_1', 'plan_2', 'plan_3')),
	CONSTRAINT "plan_reservations_clients_range" CHECK ("plan_reservations"."clients" BETWEEN 1 AND 1000),
	CONSTRAINT "plan_reservations_consent_text_version_format" CHECK ("plan_reservations"."consent_text_version" ~ '^[a-z0-9][a-z0-9-]{0,62}$')
);
--> statement-breakpoint
CREATE INDEX "plan_reservations_created_at_idx" ON "plan_reservations" USING btree ("created_at");

--> statement-breakpoint
REVOKE ALL ON "plan_reservations" FROM PUBLIC;
--> statement-breakpoint
ALTER TABLE "plan_reservations" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
-- The e-mail is lower-cased only, besides trim and NFC (ADR-022 §4); the caller passes it so, as the
-- contract's normalizeEmail gives it, and anything else is refused, never rewritten. These checks
-- must stay in lock-step with the table's: an input the function accepts and the table refuses would
-- fail with a check violation whose `detail` ("Failing row contains …") carries the address.
-- Messages are fixed and never echo the address. Adding a plan needs a migration (this list and
-- plan_reservations_plan_known).
CREATE FUNCTION reserve_plan(p_email text, p_plan text, p_clients integer, p_consent boolean,
                             p_consent_text_version text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_email text := pg_catalog.lower(p_email);
BEGIN
  IF v_email IS NULL
     OR v_email <> pg_catalog.btrim(v_email)
     OR pg_catalog.octet_length(v_email) NOT BETWEEN 3 AND 254
     OR v_email !~ '^[^@[:space:]]+@[^@[:space:]]+$'
     OR v_email IS NOT NFC NORMALIZED
     OR v_email <> pg_catalog.lower(v_email)
     OR v_email ~ '[[:cntrl:]\u0085\u00A0\u1680\u180E\u2000-\u200F\u2028-\u202F\u205F\u2060\u3000\uFEFF]' THEN
    RAISE EXCEPTION 'reserve_plan: invalid email' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_plan IS NULL OR p_plan NOT IN ('plan_1', 'plan_2', 'plan_3') THEN
    RAISE EXCEPTION 'reserve_plan: unknown plan' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_clients IS NULL OR p_clients NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'reserve_plan: clients must be 1 to 1000' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_consent IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'reserve_plan: consent is required' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_consent_text_version IS NULL OR p_consent_text_version !~ '^[a-z0-9][a-z0-9-]{0,62}$' THEN
    RAISE EXCEPTION 'reserve_plan: invalid consent_text_version' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  INSERT INTO public.plan_reservations (id, email, plan, clients, consent_text_version, consented_at)
    VALUES (pg_catalog.gen_random_uuid(), v_email, p_plan, p_clients, p_consent_text_version, pg_catalog.now())
    ON CONFLICT (email, plan) DO UPDATE SET clients = plan_reservations.clients;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION reserve_plan(text, text, integer, boolean, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION reserve_plan(text, text, integer, boolean, text) TO levyrail_app;
