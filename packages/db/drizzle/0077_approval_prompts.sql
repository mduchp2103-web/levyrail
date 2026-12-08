CREATE TABLE "approval_prompts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"action_id" uuid NOT NULL,
	"identity_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"snapshot_hash" text NOT NULL,
	"with_buttons" boolean NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"outcome" text,
	CONSTRAINT "approval_prompts_action_identity_key" UNIQUE("action_id","identity_id"),
	CONSTRAINT "approval_prompts_provider_known" CHECK ("approval_prompts"."provider" IN ('telegram', 'slack')),
	CONSTRAINT "approval_prompts_hash" CHECK ("approval_prompts"."snapshot_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "approval_prompts_used" CHECK (("approval_prompts"."used_at" IS NULL AND "approval_prompts"."outcome" IS NULL) OR ("approval_prompts"."used_at" IS NOT NULL AND "approval_prompts"."outcome" IN ('approved', 'rejected', 'not_pending', 'snapshot_mismatch', 'action_expired') AND "approval_prompts"."with_buttons"))
);
--> statement-breakpoint
CREATE TABLE "chat_deliveries" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"channel" text NOT NULL,
	"destination" text NOT NULL,
	"source_id" uuid NOT NULL,
	"prompt_id" uuid,
	"status" text NOT NULL,
	"attempt" integer NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"next_attempt_at" timestamp with time zone NOT NULL,
	"claimed_at" timestamp with time zone,
	"provider_message_id" text,
	"failure_reason" text,
	"finished_at" timestamp with time zone,
	CONSTRAINT "chat_deliveries_cause_destination_key" UNIQUE("kind","source_id","channel","destination"),
	CONSTRAINT "chat_deliveries_kind_known" CHECK ("chat_deliveries"."kind" IN ('approval_pending', 'anomaly_alert', 'kill_switch_on', 'verification_mismatch')),
	CONSTRAINT "chat_deliveries_channel_known" CHECK ("chat_deliveries"."channel" IN ('telegram', 'slack', 'email')),
	CONSTRAINT "chat_deliveries_status_known" CHECK ("chat_deliveries"."status" IN ('pending', 'sent', 'retry', 'failed', 'unknown')),
	CONSTRAINT "chat_deliveries_shape" CHECK ("chat_deliveries"."destination" ~ '^[!-~]{1,254}$' AND "chat_deliveries"."attempt" BETWEEN 0 AND 5 AND (("chat_deliveries"."kind" = 'approval_pending') = ("chat_deliveries"."prompt_id" IS NOT NULL)) AND ("chat_deliveries"."prompt_id" IS NULL OR "chat_deliveries"."prompt_id" = "chat_deliveries"."source_id"))
);
--> statement-breakpoint
CREATE TABLE "chat_press_refusals" (
	"org_id" uuid NOT NULL,
	"hour" timestamp with time zone NOT NULL,
	"refused" integer NOT NULL,
	CONSTRAINT "chat_press_refusals_org_id_hour_pk" PRIMARY KEY("org_id","hour"),
	CONSTRAINT "chat_press_refusals_positive" CHECK ("chat_press_refusals"."refused" >= 1)
);
--> statement-breakpoint
ALTER TABLE "approval_prompts" ADD CONSTRAINT "approval_prompts_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approval_prompts" ADD CONSTRAINT "approval_prompts_action_id_actions_id_fk" FOREIGN KEY ("action_id") REFERENCES "public"."actions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approval_prompts" ADD CONSTRAINT "approval_prompts_identity_id_chat_identities_id_fk" FOREIGN KEY ("identity_id") REFERENCES "public"."chat_identities"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_deliveries" ADD CONSTRAINT "chat_deliveries_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_deliveries" ADD CONSTRAINT "chat_deliveries_prompt_id_approval_prompts_id_fk" FOREIGN KEY ("prompt_id") REFERENCES "public"."approval_prompts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_press_refusals" ADD CONSTRAINT "chat_press_refusals_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "approval_prompts_org_idx" ON "approval_prompts" USING btree ("org_id","created_at");--> statement-breakpoint
CREATE INDEX "chat_deliveries_due_idx" ON "chat_deliveries" USING btree ("next_attempt_at") WHERE "chat_deliveries"."status" IN ('pending', 'retry');--> statement-breakpoint
CREATE INDEX "chat_deliveries_org_idx" ON "chat_deliveries" USING btree ("org_id","created_at");
--> statement-breakpoint
-- Hand-written from here (f2 spec §3 and §4, ADR-013).
-- * approval_prompts: tenants read their rows; nothing but the functions below writes them. A
--   row is born unused, never changes its action, identity, hash or buttons, and is used once.
-- * chat_deliveries and chat_press_refusals: no tenant grant at all.
-- * A prompt goes only to a private one-to-one chat (the rule of isPrivateChat in
--   packages/notify, ADR-013 §2.3): a positive Telegram chat id, a Slack `D…` conversation.
-- * erasure_apply (body of 0075) also deletes the orgs' deliveries and prompts, before the chat
--   identities they refer to.
REVOKE ALL ON approval_prompts, chat_deliveries, chat_press_refusals FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON approval_prompts TO levyrail_app;
--> statement-breakpoint
ALTER TABLE "approval_prompts" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "chat_deliveries" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "chat_press_refusals" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY approval_prompts_read ON "approval_prompts" FOR SELECT TO levyrail_app
  USING (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER approval_prompts_same_org BEFORE INSERT ON "approval_prompts"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('action_id:actions', 'identity_id:chat_identities');
--> statement-breakpoint
CREATE TRIGGER chat_deliveries_same_org BEFORE INSERT ON "chat_deliveries"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('prompt_id:approval_prompts');
--> statement-breakpoint
CREATE FUNCTION guard_approval_prompt() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.used_at IS NOT NULL THEN
      RAISE EXCEPTION 'approval_prompts: a prompt is born unused' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.used_at IS NOT NULL
     OR NEW.used_at IS NULL
     OR (NEW.id, NEW.org_id, NEW.action_id, NEW.identity_id, NEW.provider, NEW.snapshot_hash,
         NEW.with_buttons, NEW.created_at, NEW.expires_at)
        IS DISTINCT FROM
        (OLD.id, OLD.org_id, OLD.action_id, OLD.identity_id, OLD.provider, OLD.snapshot_hash,
         OLD.with_buttons, OLD.created_at, OLD.expires_at) THEN
    RAISE EXCEPTION 'approval_prompts: a prompt only becomes used, once' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER approval_prompts_guard BEFORE INSERT OR UPDATE ON "approval_prompts"
  FOR EACH ROW EXECUTE FUNCTION guard_approval_prompt();
--> statement-breakpoint
-- Internal: is the estimate of the action within the org's chat ceiling NOW (D1)? No ceiling:
-- yes. A ceiling: only an estimate of the same currency that is not above it; an estimate in
-- another currency, or none, counts as above (amounts of two currencies are never compared).
CREATE FUNCTION chat_estimate_within_ceiling(p_org uuid, p_action uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT coalesce((
    SELECT s.chat_ceiling_micros IS NULL OR EXISTS (
             SELECT 1 FROM public.model_operations m
              WHERE m.action_id = p_action AND m.org_id = p_org AND m.kind = 'action'
                AND m.currency = s.chat_ceiling_currency
                AND m.cost_cap_micros <= s.chat_ceiling_micros)
      FROM public.notification_settings s WHERE s.org_id = p_org), true)
$$;
--> statement-breakpoint
-- f2 §3, called by the proposal in its own transaction when the action is left PENDING. One
-- prompt and one pending delivery per live identity of the org whose destination is a private
-- chat, when the org's chat delivery is on and the estimate is within the ceiling. Returns the
-- number of prompts made (0: nothing is offered in chat; the dashboard is unchanged). A second
-- call for the same action makes nothing new.
CREATE FUNCTION offer_chat_approval(p_action uuid, p_with_buttons boolean) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o uuid := public.app_current_org_id();
  t timestamptz := clock_timestamp();
  a public.actions%ROWTYPE;
  n integer;
BEGIN
  IF p_with_buttons IS NULL THEN
    RAISE EXCEPTION 'offer_chat_approval: with or without buttons' USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO a FROM public.actions x WHERE x.id = p_action AND x.org_id = o;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'offer_chat_approval: no such action in this org' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF a.authorization_status <> 'PENDING'
     OR NOT coalesce((SELECT s.chat_enabled FROM public.notification_settings s WHERE s.org_id = o), false)
     OR NOT public.chat_estimate_within_ceiling(o, a.id) THEN
    RETURN 0;
  END IF;
  WITH made AS (
    INSERT INTO public.approval_prompts
        (id, org_id, action_id, identity_id, provider, snapshot_hash, with_buttons, created_at, expires_at)
      SELECT gen_random_uuid(), o, a.id, i.id, i.provider, a.snapshot_hash, p_with_buttons, t, a.expires_at
        FROM public.chat_identities i
       WHERE i.org_id = o AND i.state = 'live'
         AND ((i.provider = 'telegram' AND i.destination ~ '^[1-9][0-9]{0,19}$')
           OR (i.provider = 'slack' AND i.destination ~ '^D[A-Z0-9]{8,20}$'))
      ON CONFLICT (action_id, identity_id) DO NOTHING
      RETURNING id, identity_id, provider
  ), sent AS (
    INSERT INTO public.chat_deliveries
        (id, org_id, kind, channel, destination, source_id, prompt_id, status, attempt,
         created_at, expires_at, next_attempt_at)
      SELECT gen_random_uuid(), o, 'approval_pending', m.provider, i.destination, m.id, m.id,
             'pending', 0, t, a.expires_at, t
        FROM made m JOIN public.chat_identities i ON i.id = m.identity_id
      RETURNING 1
  )
  SELECT count(*) INTO n FROM sent;
  RETURN n;
END
$$;
--> statement-breakpoint
-- f2 §4 step 2, called by the provider's webhook with NO org. Whose prompt is it? A row comes
-- back only when the prompt has buttons and its identity is live, of this provider and this
-- external id, and its user is of the prompt's org. Anything else returns no row and says
-- nothing; a press on an existing prompt by someone else is counted, one row per (org, hour).
-- Slack answers nothing until installations exist (its team id cannot be checked yet).
CREATE FUNCTION resolve_chat_press(p_prompt uuid, p_provider text, p_external_id text)
RETURNS TABLE (org_id uuid, user_id uuid, action_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  po uuid;
BEGIN
  RETURN QUERY
    SELECT p.org_id, i.user_id, p.action_id
      FROM public.approval_prompts p
      JOIN public.chat_identities i ON i.id = p.identity_id AND i.org_id = p.org_id
      JOIN public.users u ON u.id = i.user_id AND u.org_id = p.org_id
     WHERE p.id = p_prompt AND p.with_buttons
       AND p_provider = 'telegram' AND p.provider = p_provider AND i.provider = p_provider
       AND i.external_id = p_external_id AND i.state = 'live';
  IF FOUND THEN
    RETURN;
  END IF;
  SELECT p.org_id INTO po FROM public.approval_prompts p WHERE p.id = p_prompt;
  IF po IS NOT NULL THEN
    INSERT INTO public.chat_press_refusals AS r (org_id, hour, refused)
      VALUES (po, date_trunc('hour', clock_timestamp()), 1)
      ON CONFLICT (org_id, hour) DO UPDATE SET refused = r.refused + 1;
  END IF;
END
$$;
--> statement-breakpoint
-- f2 §4 steps 3 to 5, first half: inside the org of resolve_chat_press, in the transaction of
-- the decision. Locks the prompt row and says what the press may do:
--   not_found          no prompt with buttons of this org
--   used               a press already ended it: `outcome` is that first outcome
--   identity_not_live  the identity is no longer live, or is not this user's
--   account_locked     the org is locked (api-spec §6.1)
--   chat_off           the org turned chat delivery off
--   above_ceiling      the estimate is above the ceiling as it is NOW
--   open               decide with `snapshot_hash`, then call finish_chat_press
-- The four refusals in the middle do not use the prompt up: they describe the org now.
CREATE FUNCTION begin_chat_press(p_prompt uuid, p_user uuid)
RETURNS TABLE (state text, action_id uuid, snapshot_hash text, outcome text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o uuid := public.app_current_org_id();
  p public.approval_prompts%ROWTYPE;
  s text;
BEGIN
  SELECT * INTO p FROM public.approval_prompts x
    WHERE x.id = p_prompt AND x.org_id = o AND x.with_buttons FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'not_found'::text, NULL::uuid, NULL::text, NULL::text;
    RETURN;
  END IF;
  IF p.used_at IS NOT NULL THEN
    s := 'used';
  ELSIF NOT EXISTS (
      SELECT 1 FROM public.chat_identities i JOIN public.users u ON u.id = i.user_id AND u.org_id = o
       WHERE i.id = p.identity_id AND i.org_id = o AND i.user_id = p_user AND i.state = 'live') THEN
    s := 'identity_not_live';
  ELSIF public.org_locked(o) THEN
    s := 'account_locked';
  ELSIF NOT coalesce((SELECT n.chat_enabled FROM public.notification_settings n WHERE n.org_id = o), false) THEN
    s := 'chat_off';
  ELSIF NOT public.chat_estimate_within_ceiling(o, p.action_id) THEN
    s := 'above_ceiling';
  ELSE
    s := 'open';
  END IF;
  RETURN QUERY SELECT s, p.action_id, p.snapshot_hash, p.outcome;
END
$$;
--> statement-breakpoint
-- Second half: the decision was made (or found impossible for good) in this transaction; the
-- prompt is used up with its outcome. Raises unless exactly one unused prompt of the org is hit.
CREATE FUNCTION finish_chat_press(p_prompt uuid, p_outcome text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  UPDATE public.approval_prompts x SET used_at = clock_timestamp(), outcome = p_outcome
    WHERE x.id = p_prompt AND x.org_id = public.app_current_org_id() AND x.with_buttons
      AND x.used_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'finish_chat_press: no open prompt' USING ERRCODE = 'check_violation';
  END IF;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION guard_approval_prompt(), chat_estimate_within_ceiling(uuid, uuid),
  offer_chat_approval(uuid, boolean), resolve_chat_press(uuid, text, text),
  begin_chat_press(uuid, uuid), finish_chat_press(uuid, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION offer_chat_approval(uuid, boolean), resolve_chat_press(uuid, text, text),
  begin_chat_press(uuid, uuid), finish_chat_press(uuid, text) TO levyrail_app;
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

