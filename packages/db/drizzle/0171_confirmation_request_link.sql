CREATE TABLE "confirmation_request_mails" (
	"request_id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempt" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone NOT NULL,
	"claimed_at" timestamp with time zone,
	"reason" text,
	"finished_at" timestamp with time zone,
	CONSTRAINT "confirmation_request_mails_status_known" CHECK ("confirmation_request_mails"."status" IN ('pending', 'retry', 'unknown', 'sent', 'failed')),
	CONSTRAINT "confirmation_request_mails_shape" CHECK ("confirmation_request_mails"."attempt" BETWEEN 0 AND 5 AND ("confirmation_request_mails"."status" = 'pending') = ("confirmation_request_mails"."attempt" = 0 AND "confirmation_request_mails"."finished_at" IS NULL)
        AND ("confirmation_request_mails"."claimed_at" IS NULL) = ("confirmation_request_mails"."attempt" = 0)
        AND ("confirmation_request_mails"."status" NOT IN ('sent', 'failed') OR "confirmation_request_mails"."finished_at" IS NOT NULL)
        AND ("confirmation_request_mails"."status" NOT IN ('pending', 'retry') OR "confirmation_request_mails"."finished_at" IS NULL)
        AND ("confirmation_request_mails"."reason" IS NULL OR "confirmation_request_mails"."reason" ~ '^[a-z][a-z0-9_]{0,63}$'))
);
--> statement-breakpoint
ALTER TABLE "confirmation_request_mails" ADD CONSTRAINT "confirmation_request_mails_request_id_confirmation_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."confirmation_requests"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "confirmation_request_mails" ADD CONSTRAINT "confirmation_request_mails_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "confirmation_request_mails_due_idx" ON "confirmation_request_mails" USING btree ("next_attempt_at") WHERE "confirmation_request_mails"."status" IN ('pending', 'retry');--> statement-breakpoint
CREATE INDEX "confirmation_request_mails_org_idx" ON "confirmation_request_mails" USING btree ("org_id");
--> statement-breakpoint
-- ADR-034 §3.2, "The request". The outbox row of the link's e-mail: no tenant role touches it.
REVOKE ALL ON "confirmation_request_mails" FROM PUBLIC;
--> statement-breakpoint
ALTER TABLE "confirmation_request_mails" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TRIGGER confirmation_request_mails_same_org BEFORE INSERT ON "confirmation_request_mails"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('request_id:confirmation_requests');
--> statement-breakpoint
-- What it is about never changes, a finished row never changes, an attempt is counted by its claim and
-- only there, and a claimed row is never due again unless the send provably failed (`retry`).
CREATE FUNCTION confirmation_request_mails_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
    RAISE EXCEPTION 'confirmation_request_mails: an outbox row is never deleted' USING ERRCODE = 'restrict_violation';
  END IF;
  IF (NEW.request_id, NEW.org_id) IS DISTINCT FROM (OLD.request_id, OLD.org_id)
     OR OLD.finished_at IS NOT NULL
     OR NOT (CASE
          WHEN NEW.attempt = OLD.attempt + 1 THEN OLD.status IN ('pending', 'retry') AND NEW.status = 'unknown' AND NEW.finished_at IS NULL
          WHEN NEW.attempt = OLD.attempt AND OLD.status IN ('pending', 'retry') THEN NEW.status = 'failed'
          WHEN NEW.attempt = OLD.attempt THEN NEW.status = 'retry' OR NEW.finished_at IS NOT NULL
          ELSE false END) THEN
    RAISE EXCEPTION 'confirmation_request_mails: not a step of an outbox row' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER confirmation_request_mails_0_guard BEFORE UPDATE OR DELETE ON "confirmation_request_mails"
  FOR EACH ROW EXECUTE FUNCTION confirmation_request_mails_guard();
--> statement-breakpoint
CREATE TRIGGER confirmation_request_mails_no_truncate BEFORE TRUNCATE ON "confirmation_request_mails"
  FOR EACH STATEMENT EXECUTE FUNCTION confirmation_request_mails_guard();
--> statement-breakpoint
-- POST …/confirmation-requests: asks the client org's checked address to confirm the receipt or, while
-- the client has an active confirmation, to withdraw it (§3.2 step 5): the request then names the
-- version that was confirmed. The request, its event and its outbox row commit together. A refusal makes
-- no request; closing a dead one of the same receipt stays.
-- `outcome`, in the ADR's order: insufficient_role, not_agency_member, not_found, not_confirmable,
-- confirmation_email_unchecked, confirmation_request_open, rate_limited (20 in an hour per org), or
-- `requested` with the request.
CREATE FUNCTION request_client_confirmation(p_user uuid, p_kind text, p_receipt uuid)
RETURNS TABLE (outcome text, request_id uuid, created_at timestamptz, expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  o uuid := public.app_current_org_id();
  who text;
  r record;
  a public.receipt_confirmations%ROWTYPE;
  m public.client_confirmation_emails%ROWTYPE;
  q public.confirmation_requests%ROWTYPE;
  t timestamptz;
BEGIN
  PERFORM public.confirmation_org_lock(o);
  PERFORM public.confirmation_enter(o, p_receipt);
  PERFORM public.confirmation_agency_hold(o, p_user);
  who := public.confirmation_agency_person(o, p_user, 'approver');
  t := pg_catalog.clock_timestamp();
  IF who = 'ok' THEN
    SELECT * INTO r FROM public.confirmation_receipt(o, p_kind, p_receipt);
    IF NOT FOUND THEN
      who := 'not_found';
    END IF;
  END IF;
  IF who = 'ok' THEN
    SELECT * INTO a FROM public.confirmation_active(o, p_receipt, 'client');
    SELECT * INTO m FROM public.client_confirmation_emails x WHERE x.org_id = o;
    -- a link that ran out, or whose version is no longer the one to act on (versions only grow, so it can
    -- never work again), no longer holds the receipt's one place
    WITH gone AS (
      UPDATE public.confirmation_requests x
         SET status = CASE WHEN x.expires_at <= t THEN 'expired' ELSE 'voided' END, closed_at = t
       WHERE x.org_id = o AND (x.action_id = p_receipt OR x.verification_id = p_receipt) AND x.status = 'open'
         AND (x.expires_at <= t OR x.receipt_version IS DISTINCT FROM coalesce(a.receipt_version, r.version))
       RETURNING x.id, x.status)
    INSERT INTO public.confirmation_events (id, org_id, type, request_id, occurred_at)
      SELECT pg_catalog.gen_random_uuid(), o, 'confirmation.request_' || gone.status, gone.id, t FROM gone;
    IF r.confirmable IS NOT TRUE AND a.receipt_payload_sha256 IS NULL THEN
      who := 'not_confirmable';
    ELSIF m.checked_at IS NULL THEN
      who := 'confirmation_email_unchecked';
    ELSIF EXISTS (SELECT 1 FROM public.confirmation_requests x
                   WHERE x.org_id = o AND (x.action_id = p_receipt OR x.verification_id = p_receipt)
                     AND x.status = 'open') THEN
      who := 'confirmation_request_open';
    ELSIF (SELECT count(*) FROM public.confirmation_requests x
            WHERE x.org_id = o AND x.created_at > t - interval '1 hour') >= 20 THEN
      who := 'rate_limited';
    END IF;
  END IF;
  IF who <> 'ok' THEN
    RETURN QUERY SELECT who, NULL::uuid, NULL::timestamptz, NULL::timestamptz;
    RETURN;
  END IF;
  INSERT INTO public.confirmation_requests (id, org_id, action_id, verification_id, receipt_version,
      requested_by_user_id, email, email_checked_at, created_at, expires_at)
    VALUES (pg_catalog.gen_random_uuid(), o, CASE WHEN p_kind = 'action' THEN p_receipt END,
            CASE WHEN p_kind = 'verification' THEN p_receipt END, coalesce(a.receipt_version, r.version),
            p_user, m.email, m.checked_at, t, t + interval '7 days')
    RETURNING * INTO q;
  INSERT INTO public.confirmation_request_mails (request_id, org_id, next_attempt_at) VALUES (q.id, o, q.created_at);
  INSERT INTO public.confirmation_events (id, org_id, type, request_id, actor_user_id, occurred_at)
    VALUES (pg_catalog.gen_random_uuid(), o, 'confirmation.requested', q.id, p_user, q.created_at);
  RETURN QUERY SELECT 'requested'::text, q.id, q.created_at, q.expires_at;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION confirmation_request_mails_guard(),
  request_client_confirmation(uuid, text, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION request_client_confirmation(uuid, text, uuid) TO levyrail_app;
