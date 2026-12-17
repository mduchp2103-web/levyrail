ALTER TABLE "outbox_deliveries" DROP CONSTRAINT "outbox_deliveries_status_known";--> statement-breakpoint
ALTER TABLE "webhook_endpoint_events" DROP CONSTRAINT "webhook_endpoint_events_kind_known";--> statement-breakpoint
ALTER TABLE "outbox_deliveries" ADD COLUMN "resent_by_user_id" uuid;--> statement-breakpoint
ALTER TABLE "webhook_endpoint_events" ADD COLUMN "user_id" uuid;--> statement-breakpoint
ALTER TABLE "outbox_deliveries" ADD CONSTRAINT "outbox_deliveries_resent_by_user_id_users_id_fk" FOREIGN KEY ("resent_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_endpoint_events" ADD CONSTRAINT "webhook_endpoint_events_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_endpoints" ADD CONSTRAINT "webhook_endpoints_secret_pii_id_key" UNIQUE("secret_pii_id");--> statement-breakpoint
ALTER TABLE "outbox_deliveries" ADD CONSTRAINT "outbox_deliveries_status_known" CHECK ("outbox_deliveries"."status" IN ('pending', 'claimed', 'delivered', 'retry', 'failed', 'unknown'));--> statement-breakpoint
ALTER TABLE "webhook_endpoint_events" ADD CONSTRAINT "webhook_endpoint_events_kind_known" CHECK ("webhook_endpoint_events"."kind" IN ('created', 'activated', 'deactivated', 'auto_deactivated'));--> statement-breakpoint
-- ADR-028 §2.5, step 3 (first half): who creates and switches an endpoint, the caps of §2.1, the
-- state `unknown` and the closed error codes. The claim, the event-type allowlist, the resend, the
-- ping and the global fan-out are the second half.
--
-- The closed error codes. NOT VALID: rows written before keep their free text; every new row is
-- checked. `erased` is the tombstone of 0067, so erasure keeps working.
ALTER TABLE "outbox_deliveries" ADD CONSTRAINT "outbox_deliveries_error_known"
  CHECK ("error" IS NULL OR "error" IN ('blocked_host', 'blocked_address', 'dns', 'connect', 'tls',
         'timeout', 'too_large', 'redirect', 'http', 'lease_lost', 'endpoint_inactive', 'erased')) NOT VALID;
--> statement-breakpoint
-- A resend is a person's `pending` row with attempt 0 (§2.5); no other row names a person.
ALTER TABLE "outbox_deliveries" ADD CONSTRAINT "outbox_deliveries_resent_by"
  CHECK ("resent_by_user_id" IS NULL OR ("status" = 'pending' AND "attempt" = 0 AND "seq" > 0));
--> statement-breakpoint
-- A person creates and switches; only the system switches off a failing endpoint. NOT VALID: the
-- `activated` and `deactivated` rows written before 0124 have no user.
ALTER TABLE "webhook_endpoint_events" ADD CONSTRAINT "webhook_endpoint_events_user"
  CHECK (("kind" = 'auto_deactivated') = ("user_id" IS NULL)) NOT VALID;
--> statement-breakpoint
-- A URL is at most 2048 characters (§2.1). Validated: a longer row of before would otherwise be
-- re-checked on its next switch and could never be switched off, so the migration fails instead.
ALTER TABLE "webhook_endpoints" ADD CONSTRAINT "webhook_endpoints_url_length"
  CHECK (char_length("url") <= 2048);
--> statement-breakpoint
-- The same-org check of 0012 gains the two person columns: a user of another org is never written.
CREATE OR REPLACE FUNCTION check_outbox_same_org() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_TABLE_NAME = 'inbox_processing' THEN
    IF public.org_of('inbox_events', NEW.inbox_event_id) IS DISTINCT FROM NEW.org_id THEN PERFORM public.reject_cross_org('inbox_event_id'); END IF;
  ELSIF TG_TABLE_NAME = 'inbox_events' THEN
    IF NEW.payload_pii_id IS NOT NULL AND public.org_of('pii_values', NEW.payload_pii_id) IS DISTINCT FROM NEW.org_id THEN PERFORM public.reject_cross_org('payload_pii_id'); END IF;
  ELSIF TG_TABLE_NAME = 'webhook_endpoints' THEN
    IF public.org_of('pii_values', NEW.secret_pii_id) IS DISTINCT FROM NEW.org_id THEN PERFORM public.reject_cross_org('secret_pii_id'); END IF;
  ELSIF TG_TABLE_NAME = 'webhook_endpoint_events' THEN
    IF public.org_of('webhook_endpoints', NEW.endpoint_id) IS DISTINCT FROM NEW.org_id THEN PERFORM public.reject_cross_org('endpoint_id'); END IF;
    IF NEW.user_id IS NOT NULL AND public.org_of('users', NEW.user_id) IS DISTINCT FROM NEW.org_id THEN PERFORM public.reject_cross_org('user_id'); END IF;
  ELSE
    IF public.org_of('outbox_events', NEW.outbox_event_id) IS DISTINCT FROM NEW.org_id THEN PERFORM public.reject_cross_org('outbox_event_id'); END IF;
    IF public.org_of('webhook_endpoints', NEW.endpoint_id) IS DISTINCT FROM NEW.org_id THEN PERFORM public.reject_cross_org('endpoint_id'); END IF;
    IF NEW.resent_by_user_id IS NOT NULL AND public.org_of('users', NEW.resent_by_user_id) IS DISTINCT FROM NEW.org_id THEN PERFORM public.reject_cross_org('resent_by_user_id'); END IF;
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
-- An endpoint is created only here (§2.5), so the caps of §2.1 hold: 5 active and 50 rows per
-- org, counted under a lock on the org. The app role loses INSERT on the table.
REVOKE INSERT ON "webhook_endpoints" FROM levyrail_app;
--> statement-breakpoint
CREATE FUNCTION create_webhook_endpoint(p_id uuid, p_org uuid, p_user uuid, p_url text,
                                        p_event_types text[], p_secret_pii_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  -- The count below must see a create or switch that committed while this one waited for the
  -- lock: only a fresh snapshot per statement does (READ COMMITTED).
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'webhook endpoints are changed only in a READ COMMITTED transaction'
      USING ERRCODE = 'invalid_transaction_state';
  END IF;
  -- The org is the caller's (rule 2): the app sets it from the credential, never from a body.
  IF p_org IS NULL OR NOT public.app_org_visible(p_org) THEN
    RAISE EXCEPTION 'organization % not found', p_org USING ERRCODE = 'no_data_found';
  END IF;
  IF p_user IS NULL OR NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = p_user AND u.org_id = p_org) THEN
    RAISE EXCEPTION 'cross-organization reference refused: user_id' USING ERRCODE = 'foreign_key_violation';
  END IF;
  -- ADR-028 §2.1 "Who": a signed-in person with role admin or owner, held here as well as in the route.
  IF NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = p_user AND u.person_id IS NOT NULL
                   AND u.role IN ('admin', 'owner')) THEN
    RAISE EXCEPTION 'webhook endpoints are changed only by a person with role admin or owner'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- The secret is this endpoint's own vault value (§2.4): kind, org and subject `webhook:<id>`.
  IF NOT EXISTS (SELECT 1 FROM public.pii_values v JOIN public.pii_subject_keys k ON k.id = v.subject_key_id
                 WHERE v.id = p_secret_pii_id AND v.org_id = p_org AND v.kind = 'webhook_secret'
                   AND k.org_id = p_org AND k.subject_ref = 'webhook:' || p_id::text) THEN
    RAISE EXCEPTION 'webhook endpoint: the secret is not this endpoint''s vault value'
      USING ERRCODE = 'check_violation';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('webhook_endpoints:' || p_org::text, 0));
  IF (SELECT count(*) FROM public.webhook_endpoints w WHERE w.org_id = p_org) >= 50
     OR (SELECT count(*) FROM public.webhook_endpoints w WHERE w.org_id = p_org AND w.active) >= 5 THEN
    RAISE EXCEPTION 'too_many_endpoints: at most 5 active endpoints and 50 in all per organization'
      USING ERRCODE = 'LRO01';
  END IF;
  INSERT INTO public.webhook_endpoints (id, org_id, url, secret_pii_id, event_types, active)
    VALUES (p_id, p_org, p_url, p_secret_pii_id, p_event_types, true);
  INSERT INTO public.webhook_endpoint_events (id, org_id, endpoint_id, kind, occurred_at, user_id)
    VALUES (gen_random_uuid(), p_org, p_id, 'created', statement_timestamp(), p_user);
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION create_webhook_endpoint(uuid, uuid, uuid, text, text[], uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION create_webhook_endpoint(uuid, uuid, uuid, text, text[], uuid) TO levyrail_app;
--> statement-breakpoint
-- Switching gains the person and the cap (§2.5). The time is the database's, never the caller's.
-- An erased org's endpoints stay off.
DROP FUNCTION set_webhook_endpoint_active(uuid, boolean, timestamptz);
--> statement-breakpoint
CREATE FUNCTION set_webhook_endpoint_active(p_id uuid, p_user uuid, p_active boolean) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o uuid;
  e public.webhook_endpoints%ROWTYPE;
BEGIN
  -- The count below must see a create or switch that committed while this one waited for the
  -- lock: only a fresh snapshot per statement does (READ COMMITTED).
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'webhook endpoints are changed only in a READ COMMITTED transaction'
      USING ERRCODE = 'invalid_transaction_state';
  END IF;
  SELECT w.org_id INTO o FROM public.webhook_endpoints w WHERE w.id = p_id;
  IF o IS NULL OR NOT public.app_org_visible(o) THEN
    RAISE EXCEPTION 'webhook endpoint % not found', p_id USING ERRCODE = 'no_data_found';
  END IF;
  IF p_user IS NULL OR NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = p_user AND u.org_id = o) THEN
    RAISE EXCEPTION 'cross-organization reference refused: user_id' USING ERRCODE = 'foreign_key_violation';
  END IF;
  -- ADR-028 §2.1 "Who": a signed-in person with role admin or owner, held here as well as in the route.
  IF NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = p_user AND u.person_id IS NOT NULL
                   AND u.role IN ('admin', 'owner')) THEN
    RAISE EXCEPTION 'webhook endpoints are changed only by a person with role admin or owner'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('webhook_endpoints:' || o::text, 0));
  SELECT * INTO e FROM public.webhook_endpoints w WHERE w.id = p_id FOR UPDATE;
  IF e.active = p_active THEN RETURN false; END IF;
  IF p_active THEN
    IF EXISTS (SELECT 1 FROM public.org_content_erasures x WHERE x.org_id = o) THEN
      RAISE EXCEPTION 'webhook endpoint % not found', p_id USING ERRCODE = 'no_data_found';
    END IF;
    IF (SELECT count(*) FROM public.webhook_endpoints w WHERE w.org_id = o AND w.active) >= 5 THEN
      RAISE EXCEPTION 'too_many_endpoints: at most 5 active endpoints per organization'
        USING ERRCODE = 'LRO01';
    END IF;
  END IF;
  PERFORM set_config('levyrail.webhook_active', 'on', true);
  UPDATE public.webhook_endpoints SET active = p_active WHERE id = p_id;
  PERFORM set_config('levyrail.webhook_active', 'off', true);
  INSERT INTO public.webhook_endpoint_events (id, org_id, endpoint_id, kind, occurred_at, user_id)
    VALUES (gen_random_uuid(), o, p_id, CASE WHEN p_active THEN 'activated' ELSE 'deactivated' END,
            statement_timestamp(), p_user);
  RETURN true;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION set_webhook_endpoint_active(uuid, uuid, boolean) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION set_webhook_endpoint_active(uuid, uuid, boolean) TO levyrail_app;
