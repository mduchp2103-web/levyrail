CREATE TABLE "confirmation_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"type" text NOT NULL,
	"confirmation_id" uuid,
	"request_id" uuid,
	"actor_user_id" uuid,
	"occurred_at" timestamp with time zone NOT NULL,
	CONSTRAINT "confirmation_events_type_known" CHECK ("confirmation_events"."type" IN ('confirmation.requested', 'confirmation.request_expired', 'confirmation.request_voided', 'confirmation.confirmed', 'confirmation.withdrawn', 'confirmation.email_set', 'confirmation.email_checked')),
	CONSTRAINT "confirmation_events_refs" CHECK (("confirmation_events"."type" IN ('confirmation.confirmed', 'confirmation.withdrawn')) = ("confirmation_events"."confirmation_id" IS NOT NULL)
        AND ("confirmation_events"."type" IN ('confirmation.email_set', 'confirmation.email_checked'))
          = (num_nonnulls("confirmation_events"."confirmation_id", "confirmation_events"."request_id") = 0))
);
--> statement-breakpoint
CREATE TABLE "confirmation_requests" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"action_id" uuid,
	"verification_id" uuid,
	"receipt_version" integer NOT NULL,
	"requested_by_user_id" uuid NOT NULL,
	"email" text,
	"email_checked_at" timestamp with time zone NOT NULL,
	"token_hash" text,
	"status" text DEFAULT 'open' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"closed_at" timestamp with time zone,
	CONSTRAINT "confirmation_requests_token_hash_key" UNIQUE("token_hash"),
	CONSTRAINT "confirmation_requests_status_known" CHECK ("confirmation_requests"."status" IN ('open', 'used', 'expired', 'voided')),
	CONSTRAINT "confirmation_requests_receipt" CHECK (num_nonnulls("confirmation_requests"."action_id", "confirmation_requests"."verification_id") = 1 AND "confirmation_requests"."receipt_version" >= 1 AND ("confirmation_requests"."verification_id" IS NULL OR "confirmation_requests"."receipt_version" = 1)),
	CONSTRAINT "confirmation_requests_shape" CHECK (("confirmation_requests"."token_hash" IS NULL OR "confirmation_requests"."token_hash" ~ '^[0-9a-f]{64}$')
        AND ("confirmation_requests"."email" IS NULL OR ("confirmation_requests"."email" = lower("confirmation_requests"."email") AND "confirmation_requests"."email" ~ '^[!-~]{3,254}$' AND position('@' in "confirmation_requests"."email") > 1))
        AND "confirmation_requests"."expires_at" > "confirmation_requests"."created_at" AND "confirmation_requests"."expires_at" <= "confirmation_requests"."created_at" + interval '7 days'
        AND ("confirmation_requests"."status" = 'open') = ("confirmation_requests"."closed_at" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "receipt_confirmations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"action_id" uuid,
	"verification_id" uuid,
	"receipt_version" integer NOT NULL,
	"receipt_payload_sha256" "bytea",
	"party" text NOT NULL,
	"withdraws" uuid,
	"user_id" uuid,
	"request_id" uuid,
	"confirmed_at" timestamp with time zone NOT NULL,
	"address_changed_since_confirmation" boolean DEFAULT false NOT NULL,
	CONSTRAINT "receipt_confirmations_withdraws_key" UNIQUE("withdraws"),
	CONSTRAINT "receipt_confirmations_request_id_key" UNIQUE("request_id"),
	CONSTRAINT "receipt_confirmations_party_known" CHECK ("receipt_confirmations"."party" IN ('agency', 'client')),
	CONSTRAINT "receipt_confirmations_receipt" CHECK (num_nonnulls("receipt_confirmations"."action_id", "receipt_confirmations"."verification_id") = 1 AND "receipt_confirmations"."receipt_version" >= 1 AND ("receipt_confirmations"."verification_id" IS NULL OR "receipt_confirmations"."receipt_version" = 1)),
	CONSTRAINT "receipt_confirmations_shape" CHECK (("receipt_confirmations"."party" = 'agency') = ("receipt_confirmations"."user_id" IS NOT NULL) AND ("receipt_confirmations"."party" = 'client') = ("receipt_confirmations"."request_id" IS NOT NULL)
        AND "receipt_confirmations"."withdraws" IS DISTINCT FROM "receipt_confirmations"."id"
        AND ("receipt_confirmations"."receipt_payload_sha256" IS NULL OR octet_length("receipt_confirmations"."receipt_payload_sha256") = 32))
);
--> statement-breakpoint
ALTER TABLE "confirmation_events" ADD CONSTRAINT "confirmation_events_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "confirmation_events" ADD CONSTRAINT "confirmation_events_confirmation_id_receipt_confirmations_id_fk" FOREIGN KEY ("confirmation_id") REFERENCES "public"."receipt_confirmations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "confirmation_events" ADD CONSTRAINT "confirmation_events_request_id_confirmation_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."confirmation_requests"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "confirmation_events" ADD CONSTRAINT "confirmation_events_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "confirmation_requests" ADD CONSTRAINT "confirmation_requests_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "confirmation_requests" ADD CONSTRAINT "confirmation_requests_action_id_actions_id_fk" FOREIGN KEY ("action_id") REFERENCES "public"."actions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "confirmation_requests" ADD CONSTRAINT "confirmation_requests_verification_id_verifications_id_fk" FOREIGN KEY ("verification_id") REFERENCES "public"."verifications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "confirmation_requests" ADD CONSTRAINT "confirmation_requests_requested_by_user_id_users_id_fk" FOREIGN KEY ("requested_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipt_confirmations" ADD CONSTRAINT "receipt_confirmations_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipt_confirmations" ADD CONSTRAINT "receipt_confirmations_action_id_actions_id_fk" FOREIGN KEY ("action_id") REFERENCES "public"."actions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipt_confirmations" ADD CONSTRAINT "receipt_confirmations_verification_id_verifications_id_fk" FOREIGN KEY ("verification_id") REFERENCES "public"."verifications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipt_confirmations" ADD CONSTRAINT "receipt_confirmations_withdraws_receipt_confirmations_id_fk" FOREIGN KEY ("withdraws") REFERENCES "public"."receipt_confirmations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipt_confirmations" ADD CONSTRAINT "receipt_confirmations_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipt_confirmations" ADD CONSTRAINT "receipt_confirmations_request_id_confirmation_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."confirmation_requests"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "confirmation_events_org_idx" ON "confirmation_events" USING btree ("org_id","occurred_at");--> statement-breakpoint
CREATE UNIQUE INDEX "confirmation_requests_one_open_action" ON "confirmation_requests" USING btree ("action_id") WHERE "confirmation_requests"."status" = 'open';--> statement-breakpoint
CREATE UNIQUE INDEX "confirmation_requests_one_open_verification" ON "confirmation_requests" USING btree ("verification_id") WHERE "confirmation_requests"."status" = 'open';--> statement-breakpoint
CREATE INDEX "confirmation_requests_org_idx" ON "confirmation_requests" USING btree ("org_id","created_at");--> statement-breakpoint
CREATE INDEX "receipt_confirmations_action_idx" ON "receipt_confirmations" USING btree ("action_id","confirmed_at");--> statement-breakpoint
CREATE INDEX "receipt_confirmations_verification_idx" ON "receipt_confirmations" USING btree ("verification_id","confirmed_at");--> statement-breakpoint
CREATE INDEX "receipt_confirmations_org_idx" ON "receipt_confirmations" USING btree ("org_id");
--> statement-breakpoint
-- Hand-written from here. ADR-034 §3.2, §3.3 (plan §7 step 3, part 1): the ledger of
-- confirmations. Nothing writes yet: the functions come in the next migration.
-- * receipt_confirmations and confirmation_events: tenant tables, append-only. The app reads its
--   org's rows; no runtime role writes: owner functions insert, on the database clock.
-- * confirmation_requests: no tenant role reads or writes it (RLS on, no policy, no grant): it
--   holds the client's address and the hash of the link token.
-- * The rules of the ledger are in the guards, so an owner function cannot break them either.
-- * Lock order: the receipt's advisory lock, the erasure gate (erasure_pass), then rows. An erasure
--   holds the gate and then takes rows, so a row lock before the gate could deadlock with it.
-- * Erasure: the address, the token hash and the payload hashes go; the rows (who, when) stay.
--   `user_id` stays too: it names a users row, and that person's own erasure clears their address in
--   people.
-- * At most one active confirmation per receipt and side, in any version (ADR-034 §3.2, as amended):
--   a side withdraws the one it gave before it confirms a newer version.
REVOKE ALL ON "receipt_confirmations", "confirmation_events", "confirmation_requests" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON "receipt_confirmations", "confirmation_events" TO levyrail_app;
--> statement-breakpoint
ALTER TABLE "receipt_confirmations" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "confirmation_events" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "confirmation_requests" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY receipt_confirmations_read ON "receipt_confirmations" FOR SELECT TO levyrail_app
  USING (app_org_visible(org_id));
--> statement-breakpoint
CREATE POLICY confirmation_events_read ON "confirmation_events" FOR SELECT TO levyrail_app
  USING (app_org_visible(org_id));
--> statement-breakpoint
-- One writer at a time per receipt: the lock of an action's writers (record_receipt_signature,
-- 0117), so a version cannot change between the check and the row. What is read after it is what
-- was committed before it only under READ COMMITTED.
CREATE FUNCTION confirmation_lock(p_receipt uuid) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF p_receipt IS NULL OR pg_catalog.current_setting('transaction_isolation') IS DISTINCT FROM 'read committed' THEN
    RAISE EXCEPTION 'confirmation_lock: one receipt, in a READ COMMITTED transaction'
      USING ERRCODE = 'feature_not_supported';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_receipt::text, 0));
END
$$;
--> statement-breakpoint
CREATE FUNCTION confirmation_requests_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  erasing boolean;
BEGIN
  IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
    RAISE EXCEPTION 'confirmation_requests: a request is never deleted' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NOT public.verification_writer_is_owner('public.confirmation_requests'::regclass) THEN
    RAISE EXCEPTION 'confirmation_requests: written by the confirmation functions only'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'open' OR NEW.token_hash IS NOT NULL OR NEW.email IS NULL THEN
      RAISE EXCEPTION 'confirmation_requests: a new request is open, has an address and no link yet'
        USING ERRCODE = 'check_violation';
    END IF;
    -- the database's clock, and 7 days (§3.2)
    NEW.created_at := pg_catalog.clock_timestamp();
    NEW.expires_at := NEW.created_at + interval '7 days';
    RETURN NEW;
  END IF;
  IF (NEW.id, NEW.org_id, NEW.action_id, NEW.verification_id, NEW.receipt_version,
      NEW.requested_by_user_id, NEW.email_checked_at, NEW.created_at, NEW.expires_at)
     IS DISTINCT FROM
     (OLD.id, OLD.org_id, OLD.action_id, OLD.verification_id, OLD.receipt_version,
      OLD.requested_by_user_id, OLD.email_checked_at, OLD.created_at, OLD.expires_at) THEN
    RAISE EXCEPTION 'confirmation_requests: what a request is about never changes'
      USING ERRCODE = 'restrict_violation';
  END IF;
  erasing := coalesce(pg_catalog.current_setting('levyrail.erasure', true) = 'on', false)
             AND EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = OLD.org_id);
  IF erasing AND NEW.email IS NULL AND NEW.token_hash IS NULL
     AND NEW.status = (CASE WHEN OLD.status = 'open' THEN 'voided' ELSE OLD.status END) THEN
    RETURN NEW;
  END IF;
  IF NEW.email IS DISTINCT FROM OLD.email OR OLD.status <> 'open'
     OR (NEW.token_hash IS NULL AND OLD.token_hash IS NOT NULL) THEN
    RAISE EXCEPTION 'confirmation_requests: a closed request, and its address, never change'
      USING ERRCODE = 'restrict_violation';
  END IF;
  -- `used` comes with its confirmation (rule 3), `expired` with its time. A link's hash may be
  -- replaced while the request is open: a send that provably failed is retried with a new token.
  IF NEW.status = 'used' AND NOT EXISTS (SELECT 1 FROM public.receipt_confirmations c WHERE c.request_id = NEW.id)
     OR NEW.status = 'expired' AND NEW.expires_at > pg_catalog.clock_timestamp() THEN
    RAISE EXCEPTION 'confirmation_requests: used needs its confirmation, expired its time'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status <> 'open' THEN
    NEW.closed_at := pg_catalog.clock_timestamp();
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER confirmation_requests_0_guard BEFORE INSERT OR UPDATE OR DELETE ON "confirmation_requests"
  FOR EACH ROW EXECUTE FUNCTION confirmation_requests_guard();
--> statement-breakpoint
CREATE TRIGGER confirmation_requests_no_truncate BEFORE TRUNCATE ON "confirmation_requests"
  FOR EACH STATEMENT EXECUTE FUNCTION confirmation_requests_guard();
--> statement-breakpoint
CREATE TRIGGER confirmation_requests_same_org BEFORE INSERT ON "confirmation_requests"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('action_id:actions', 'verification_id:verifications',
    'requested_by_user_id:users');
--> statement-breakpoint
CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON "confirmation_requests"
  FOR EACH ROW EXECUTE FUNCTION erasure_guard('refuse');
--> statement-breakpoint
CREATE FUNCTION receipt_confirmations_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  w public.receipt_confirmations%ROWTYPE;
  q public.confirmation_requests%ROWTYPE;
BEGIN
  IF TG_OP = 'UPDATE' AND pg_catalog.current_setting('levyrail.erasure', true) = 'on'
     AND NEW.receipt_payload_sha256 IS NULL
     AND (pg_catalog.to_jsonb(NEW) - 'receipt_payload_sha256') = (pg_catalog.to_jsonb(OLD) - 'receipt_payload_sha256')
     AND EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = OLD.org_id) THEN
    RETURN NEW;
  END IF;
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'table % is append-only: % is not allowed', TG_TABLE_NAME, TG_OP
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT public.verification_writer_is_owner('public.receipt_confirmations'::regclass) THEN
    RAISE EXCEPTION 'receipt_confirmations: written by the confirmation functions only'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.receipt_payload_sha256 IS NULL THEN
    RAISE EXCEPTION 'receipt_confirmations: a confirmation names the bytes it confirms'
      USING ERRCODE = 'check_violation';
  END IF;
  PERFORM public.confirmation_lock(coalesce(NEW.action_id, NEW.verification_id));
  PERFORM public.erasure_pass(NEW.org_id); -- before the request's row lock; zz_erasure_guard refuses
  NEW.confirmed_at := pg_catalog.clock_timestamp();
  IF NEW.withdraws IS NOT NULL THEN
    -- of the same receipt, version and party; a confirmation, not a withdrawal; UNIQUE (withdraws)
    -- lets it be withdrawn once
    SELECT * INTO w FROM public.receipt_confirmations x WHERE x.id = NEW.withdraws;
    IF NOT FOUND OR w.withdraws IS NOT NULL
       OR (w.org_id, w.action_id, w.verification_id, w.receipt_version, w.receipt_payload_sha256, w.party)
          IS DISTINCT FROM
          (NEW.org_id, NEW.action_id, NEW.verification_id, NEW.receipt_version, NEW.receipt_payload_sha256, NEW.party) THEN
      RAISE EXCEPTION 'receipt_confirmations: a withdrawal names a confirmation of the same receipt and party'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF EXISTS (SELECT 1 FROM public.receipt_confirmations x
                 WHERE x.org_id = NEW.org_id AND x.party = NEW.party AND x.withdraws IS NULL
                   AND (x.action_id = NEW.action_id OR x.verification_id = NEW.verification_id)
                   AND NOT EXISTS (SELECT 1 FROM public.receipt_confirmations y WHERE y.withdraws = x.id)) THEN
    RAISE EXCEPTION 'receipt_confirmations: this party has an active confirmation of this receipt'
      USING ERRCODE = 'unique_violation';
  END IF;
  IF NEW.request_id IS NOT NULL THEN
    SELECT * INTO q FROM public.confirmation_requests x WHERE x.id = NEW.request_id FOR UPDATE;
    IF NOT FOUND OR q.status <> 'open' OR q.expires_at <= NEW.confirmed_at
       OR (q.org_id, q.action_id, q.verification_id) IS DISTINCT FROM (NEW.org_id, NEW.action_id, NEW.verification_id)
       OR (NEW.withdraws IS NULL AND q.receipt_version <> NEW.receipt_version) THEN
      RAISE EXCEPTION 'receipt_confirmations: a client confirms through an open request of this receipt'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  -- §3.3: the writer does not say it, the database does. A client row always has its request (CHECK).
  NEW.address_changed_since_confirmation :=
    coalesce(NEW.withdraws IS NOT NULL AND NEW.party = 'client' AND q.email_checked_at > w.confirmed_at, false);
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER receipt_confirmations_0_guard BEFORE INSERT OR UPDATE OR DELETE ON "receipt_confirmations"
  FOR EACH ROW EXECUTE FUNCTION receipt_confirmations_guard();
--> statement-breakpoint
-- A token's use commits with its confirmation (rule 3).
CREATE FUNCTION receipt_confirmations_use_request() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  UPDATE public.confirmation_requests q SET status = 'used', closed_at = NEW.confirmed_at
   WHERE q.id = NEW.request_id;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER receipt_confirmations_use_request AFTER INSERT ON "receipt_confirmations"
  FOR EACH ROW WHEN (NEW.request_id IS NOT NULL) EXECUTE FUNCTION receipt_confirmations_use_request();
--> statement-breakpoint
CREATE TRIGGER receipt_confirmations_no_truncate BEFORE TRUNCATE ON "receipt_confirmations"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER receipt_confirmations_same_org BEFORE INSERT ON "receipt_confirmations"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('action_id:actions', 'verification_id:verifications',
    'withdraws:receipt_confirmations', 'user_id:users', 'request_id:confirmation_requests');
--> statement-breakpoint
CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON "receipt_confirmations"
  FOR EACH ROW EXECUTE FUNCTION erasure_guard('refuse');
--> statement-breakpoint
CREATE FUNCTION confirmation_events_writer() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NOT public.verification_writer_is_owner('public.confirmation_events'::regclass) THEN
    RAISE EXCEPTION 'confirmation_events: written by the confirmation functions only'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  NEW.occurred_at := pg_catalog.clock_timestamp();
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER confirmation_events_0_writer BEFORE INSERT ON "confirmation_events"
  FOR EACH ROW EXECUTE FUNCTION confirmation_events_writer();
--> statement-breakpoint
CREATE TRIGGER confirmation_events_append_only BEFORE UPDATE OR DELETE ON "confirmation_events"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER confirmation_events_no_truncate BEFORE TRUNCATE ON "confirmation_events"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER confirmation_events_same_org BEFORE INSERT ON "confirmation_events"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('confirmation_id:receipt_confirmations',
    'request_id:confirmation_requests', 'actor_user_id:users');
--> statement-breakpoint
-- What an erasure does here, called by erasure_apply once the orgs are marked erased and
-- levyrail.erasure is on. A later table of ADR-034 changes this function, not erasure_apply.
CREATE FUNCTION confirmation_erase(p_orgs uuid[]) RETURNS jsonb
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  n bigint;
  c jsonb := '{}'::jsonb;
BEGIN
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
REVOKE ALL ON FUNCTION confirmation_lock(uuid), confirmation_requests_guard(), receipt_confirmations_guard(),
  receipt_confirmations_use_request(), confirmation_events_writer(), confirmation_erase(uuid[]) FROM PUBLIC;
--> statement-breakpoint
-- erasure_apply (0151) with one addition: the call of confirmation_erase.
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
  -- 0166 (ADR-023 §2.1 and §6, ADR-032 §3.9): the orgs' verification leaves and their salts (and,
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
