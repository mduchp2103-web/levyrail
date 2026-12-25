CREATE TABLE "client_confirmation_emails" (
	"org_id" uuid PRIMARY KEY NOT NULL,
	"email" text NOT NULL,
	"set_by_user_id" uuid NOT NULL,
	"set_at" timestamp with time zone NOT NULL,
	"checked_at" timestamp with time zone,
	"code_hmac" text,
	"code_expires_at" timestamp with time zone NOT NULL,
	"code_attempts" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "client_confirmation_emails_shape" CHECK ("client_confirmation_emails"."email" = lower("client_confirmation_emails"."email") AND "client_confirmation_emails"."email" ~ '^[!-~]{3,254}$' AND position('@' in "client_confirmation_emails"."email") > 1
        AND ("client_confirmation_emails"."code_hmac" IS NULL OR "client_confirmation_emails"."code_hmac" ~ '^[0-9a-f]{64}$')
        AND ("client_confirmation_emails"."checked_at" IS NULL) = ("client_confirmation_emails"."code_hmac" IS NOT NULL)
        AND "client_confirmation_emails"."code_attempts" BETWEEN 0 AND 5
        AND "client_confirmation_emails"."code_expires_at" > "client_confirmation_emails"."set_at" AND "client_confirmation_emails"."code_expires_at" <= "client_confirmation_emails"."set_at" + interval '30 minutes')
);
--> statement-breakpoint
ALTER TABLE "client_confirmation_emails" ADD CONSTRAINT "client_confirmation_emails_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_confirmation_emails" ADD CONSTRAINT "client_confirmation_emails_set_by_user_id_users_id_fk" FOREIGN KEY ("set_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
-- ADR-034 §3.2, "The client's address". No tenant role touches the table: the functions below do.
REVOKE ALL ON "client_confirmation_emails" FROM PUBLIC;
--> statement-breakpoint
ALTER TABLE "client_confirmation_emails" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TRIGGER client_confirmation_emails_same_org BEFORE INSERT OR UPDATE ON "client_confirmation_emails"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('set_by_user_id:users');
--> statement-breakpoint
CREATE TRIGGER zz_erasure_guard BEFORE INSERT OR UPDATE ON "client_confirmation_emails"
  FOR EACH ROW EXECUTE FUNCTION erasure_guard('refuse');
--> statement-breakpoint
-- One writer at a time per client org for its address and its requests: a request never goes to an
-- address that is being replaced. Taken first of all; the erasure gate comes after the
-- last advisory lock and before the first row lock (the order of the ledger's migration).
CREATE FUNCTION confirmation_org_lock(p_org uuid) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF p_org IS NULL OR pg_catalog.current_setting('transaction_isolation') IS DISTINCT FROM 'read committed' THEN
    RAISE EXCEPTION 'confirmation_org_lock: one org, in a READ COMMITTED transaction'
      USING ERRCODE = 'feature_not_supported';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('confirmation_org:' || p_org::text, 0));
END
$$;
--> statement-breakpoint
-- PUT …/confirmation-email: the address, unchecked, with the HMAC of the code the route e-mails once
-- this has committed. It replaces the one before and voids every open request of the org: `set`. The same
-- address while it is unchecked gets the new code; while it is checked nothing changes and the route sends
-- nothing: `unchanged`. Or insufficient_role or not_agency_member.
CREATE FUNCTION set_client_confirmation_email(p_user uuid, p_email text, p_code_hmac text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o uuid := public.app_current_org_id();
  who text;
  t timestamptz;
BEGIN
  PERFORM public.confirmation_org_lock(o);
  PERFORM public.erasure_pass(o);
  PERFORM public.confirmation_agency_hold(o, p_user);
  who := public.confirmation_agency_person(o, p_user, 'admin');
  IF who <> 'ok' THEN
    RETURN who;
  END IF;
  IF p_email IS NULL OR p_code_hmac IS NULL THEN
    RAISE EXCEPTION 'set_client_confirmation_email: an address and the HMAC of its code'
      USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM public.client_confirmation_emails x
              WHERE x.org_id = o AND x.email = p_email AND x.checked_at IS NOT NULL) THEN
    RETURN 'unchanged';
  END IF;
  t := pg_catalog.clock_timestamp();
  INSERT INTO public.client_confirmation_emails AS m
      (org_id, email, set_by_user_id, set_at, checked_at, code_hmac, code_expires_at, code_attempts)
    VALUES (o, p_email, p_user, t, NULL, p_code_hmac, t + interval '30 minutes', 0)
    ON CONFLICT (org_id) DO UPDATE
      SET email = EXCLUDED.email, set_by_user_id = EXCLUDED.set_by_user_id, set_at = EXCLUDED.set_at,
          checked_at = NULL, code_hmac = EXCLUDED.code_hmac, code_expires_at = EXCLUDED.code_expires_at,
          code_attempts = 0;
  WITH gone AS (
    UPDATE public.confirmation_requests q SET status = 'voided', closed_at = t
     WHERE q.org_id = o AND q.status = 'open' RETURNING q.id)
  INSERT INTO public.confirmation_events (id, org_id, type, request_id, actor_user_id, occurred_at)
    SELECT pg_catalog.gen_random_uuid(), o, 'confirmation.request_voided', gone.id, p_user, t FROM gone;
  INSERT INTO public.confirmation_events (id, org_id, type, actor_user_id, occurred_at)
    VALUES (pg_catalog.gen_random_uuid(), o, 'confirmation.email_set', p_user, t);
  RETURN 'set';
END
$$;
--> statement-breakpoint
-- POST …/confirmation-email/check. The caller commits in every case: a wrong code is counted by this
-- statement, not by an error. `checked`; or `code_invalid`, one answer for no code, a wrong one, one
-- after 30 minutes and a sixth attempt (the fifth still counts); or a refusal of the person.
CREATE FUNCTION check_client_confirmation_email(p_user uuid, p_code_hmac text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o uuid := public.app_current_org_id();
  who text;
  m public.client_confirmation_emails%ROWTYPE;
  t timestamptz;
BEGIN
  PERFORM public.confirmation_org_lock(o);
  PERFORM public.erasure_pass(o);
  PERFORM public.confirmation_agency_hold(o, p_user);
  who := public.confirmation_agency_person(o, p_user, 'admin');
  IF who <> 'ok' THEN
    RETURN who;
  END IF;
  t := pg_catalog.clock_timestamp();
  SELECT * INTO m FROM public.client_confirmation_emails x WHERE x.org_id = o FOR UPDATE;
  IF NOT FOUND OR m.code_hmac IS NULL OR m.code_expires_at <= t OR m.code_attempts >= 5 THEN
    RETURN 'code_invalid';
  END IF;
  IF m.code_hmac IS DISTINCT FROM p_code_hmac THEN
    UPDATE public.client_confirmation_emails x SET code_attempts = x.code_attempts + 1 WHERE x.org_id = o;
    RETURN 'code_invalid';
  END IF;
  UPDATE public.client_confirmation_emails x SET checked_at = t, code_hmac = NULL WHERE x.org_id = o;
  INSERT INTO public.confirmation_events (id, org_id, type, actor_user_id, occurred_at)
    VALUES (pg_catalog.gen_random_uuid(), o, 'confirmation.email_checked', p_user, t);
  RETURN 'checked';
END
$$;
--> statement-breakpoint
-- The address, for an `admin` of the client org only (§3.2, "Who sees it"). `outcome` is `ok` or
-- insufficient_role; `status` is none, unchecked or checked.
CREATE FUNCTION client_confirmation_email(p_user uuid)
RETURNS TABLE (outcome text, email text, status text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  o uuid := public.app_current_org_id();
BEGIN
  IF public.confirmation_agency_person(o, p_user, 'admin') = 'insufficient_role' THEN
    RETURN QUERY SELECT 'insufficient_role'::text, NULL::text, NULL::text;
    RETURN;
  END IF;
  RETURN QUERY
    SELECT 'ok'::text, m.email,
           CASE WHEN m.org_id IS NULL THEN 'none' WHEN m.checked_at IS NULL THEN 'unchecked' ELSE 'checked' END
      FROM (SELECT 1) one LEFT JOIN public.client_confirmation_emails m ON m.org_id = o;
END
$$;
--> statement-breakpoint
-- The body before, and the address of the erased orgs.
CREATE OR REPLACE FUNCTION confirmation_erase(p_orgs uuid[]) RETURNS jsonb
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  n bigint;
  c jsonb := '{}'::jsonb;
BEGIN
  DELETE FROM public.client_confirmation_emails m WHERE m.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || pg_catalog.jsonb_build_object('client_confirmation_emails_deleted', n);
  INSERT INTO public.confirmation_events (id, org_id, type, request_id, occurred_at)
    SELECT pg_catalog.gen_random_uuid(), q.org_id, 'confirmation.request_voided', q.id, pg_catalog.clock_timestamp()
      FROM public.confirmation_requests q WHERE q.org_id = ANY (p_orgs) AND q.status = 'open';
  UPDATE public.confirmation_requests q
     SET email = NULL, token_hash = NULL,
         closed_at = coalesce(q.closed_at, pg_catalog.clock_timestamp()),
         status = CASE WHEN q.status = 'open' THEN 'voided' ELSE q.status END
   WHERE q.org_id = ANY (p_orgs) AND (q.email IS NOT NULL OR q.token_hash IS NOT NULL OR q.status = 'open');
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || pg_catalog.jsonb_build_object('confirmation_requests_redacted', n);
  UPDATE public.receipt_confirmations x SET receipt_payload_sha256 = NULL
   WHERE x.org_id = ANY (p_orgs) AND x.receipt_payload_sha256 IS NOT NULL;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN c || pg_catalog.jsonb_build_object('receipt_confirmations_redacted', n);
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION confirmation_org_lock(uuid), set_client_confirmation_email(uuid, text, text),
  check_client_confirmation_email(uuid, text), client_confirmation_email(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION set_client_confirmation_email(uuid, text, text),
  check_client_confirmation_email(uuid, text), client_confirmation_email(uuid) TO levyrail_app;
