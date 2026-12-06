CREATE TABLE "wallet_limit_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"network" text NOT NULL,
	"asset" text NOT NULL,
	"wallet" text NOT NULL,
	"actor_user_id" uuid NOT NULL,
	"before" jsonb,
	"after" jsonb NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "wallet_limit_events_objects" CHECK (jsonb_typeof("wallet_limit_events"."after") = 'object' AND ("wallet_limit_events"."before" IS NULL OR jsonb_typeof("wallet_limit_events"."before") = 'object'))
);
--> statement-breakpoint
CREATE TABLE "wallet_limits" (
	"org_id" uuid NOT NULL,
	"network" text NOT NULL,
	"asset" text NOT NULL,
	"wallet" text NOT NULL,
	"max_per_payment" numeric(78,0),
	"max_per_day" numeric(78,0),
	"max_per_month" numeric(78,0),
	"allowed_recipients" text[],
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by_user_id" uuid NOT NULL,
	CONSTRAINT "wallet_limits_pk" PRIMARY KEY("org_id","network","asset","wallet"),
	CONSTRAINT "wallet_limits_network" CHECK ("wallet_limits"."network" ~ '^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,32}$'),
	CONSTRAINT "wallet_limits_asset" CHECK ("wallet_limits"."asset" ~ '^0x[0-9a-f]{40}$'),
	CONSTRAINT "wallet_limits_wallet" CHECK ("wallet_limits"."wallet" ~ '^0x[0-9a-f]{40}$'),
	CONSTRAINT "wallet_limits_not_negative" CHECK (coalesce("wallet_limits"."max_per_payment", 0) >= 0 AND coalesce("wallet_limits"."max_per_day", 0) >= 0 AND coalesce("wallet_limits"."max_per_month", 0) >= 0),
	CONSTRAINT "wallet_limits_recipients" CHECK ("wallet_limits"."allowed_recipients" IS NULL OR cardinality("wallet_limits"."allowed_recipients") = 0
        OR (cardinality("wallet_limits"."allowed_recipients") <= 100 AND array_ndims("wallet_limits"."allowed_recipients") = 1
          AND array_to_string("wallet_limits"."allowed_recipients", ',', '?') ~ '^0x[0-9a-f]{40}(,0x[0-9a-f]{40})*$'))
);
--> statement-breakpoint
CREATE TABLE "wallet_spend" (
	"action_id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"network" text NOT NULL,
	"asset" text NOT NULL,
	"wallet" text NOT NULL,
	"pay_to" text NOT NULL,
	"amount" numeric(78,0) NOT NULL,
	"counted_day" date NOT NULL,
	"limit_snapshot" jsonb NOT NULL,
	"held_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "wallet_spend_network" CHECK ("wallet_spend"."network" ~ '^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,32}$'),
	CONSTRAINT "wallet_spend_asset" CHECK ("wallet_spend"."asset" ~ '^0x[0-9a-f]{40}$'),
	CONSTRAINT "wallet_spend_wallet" CHECK ("wallet_spend"."wallet" ~ '^0x[0-9a-f]{40}$'),
	CONSTRAINT "wallet_spend_pay_to" CHECK ("wallet_spend"."pay_to" ~ '^0x[0-9a-f]{40}$'),
	CONSTRAINT "wallet_spend_amount_positive" CHECK ("wallet_spend"."amount" > 0),
	CONSTRAINT "wallet_spend_snapshot_object" CHECK (jsonb_typeof("wallet_spend"."limit_snapshot") = 'object')
);
--> statement-breakpoint
CREATE TABLE "wallet_spend_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"action_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"counted_amount" numeric(78,0),
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "wallet_spend_events_kind_known" CHECK ("wallet_spend_events"."kind" IN ('HELD', 'SPENT', 'RELEASED')),
	CONSTRAINT "wallet_spend_events_counted" CHECK (("wallet_spend_events"."kind" = 'SPENT') = ("wallet_spend_events"."counted_amount" IS NOT NULL) AND coalesce("wallet_spend_events"."counted_amount", 1) > 0)
);
--> statement-breakpoint
ALTER TABLE "wallet_limit_events" ADD CONSTRAINT "wallet_limit_events_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wallet_limit_events" ADD CONSTRAINT "wallet_limit_events_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wallet_limit_events" ADD CONSTRAINT "wallet_limit_events_wallet_fk" FOREIGN KEY ("org_id","network","asset","wallet") REFERENCES "public"."wallet_limits"("org_id","network","asset","wallet") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wallet_limits" ADD CONSTRAINT "wallet_limits_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wallet_limits" ADD CONSTRAINT "wallet_limits_updated_by_user_id_users_id_fk" FOREIGN KEY ("updated_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wallet_spend" ADD CONSTRAINT "wallet_spend_action_id_actions_id_fk" FOREIGN KEY ("action_id") REFERENCES "public"."actions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wallet_spend" ADD CONSTRAINT "wallet_spend_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wallet_spend" ADD CONSTRAINT "wallet_spend_wallet_fk" FOREIGN KEY ("org_id","network","asset","wallet") REFERENCES "public"."wallet_limits"("org_id","network","asset","wallet") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wallet_spend_events" ADD CONSTRAINT "wallet_spend_events_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wallet_spend_events" ADD CONSTRAINT "wallet_spend_events_action_id_wallet_spend_action_id_fk" FOREIGN KEY ("action_id") REFERENCES "public"."wallet_spend"("action_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "wallet_limit_events_wallet_idx" ON "wallet_limit_events" USING btree ("org_id","network","asset","wallet","recorded_at");--> statement-breakpoint
CREATE INDEX "wallet_spend_wallet_day_idx" ON "wallet_spend" USING btree ("org_id","network","asset","wallet","counted_day");--> statement-breakpoint
CREATE UNIQUE INDEX "wallet_spend_events_held_unique" ON "wallet_spend_events" USING btree ("action_id") WHERE "wallet_spend_events"."kind" = 'HELD';--> statement-breakpoint
CREATE UNIQUE INDEX "wallet_spend_events_end_unique" ON "wallet_spend_events" USING btree ("action_id") WHERE "wallet_spend_events"."kind" <> 'HELD';
--> statement-breakpoint
-- x402 wallet limits (ADR-009 §2.4, §2.5; docs/debut/f6-x402-wallet-limit-spec.md §3, §4).
-- * wallet_limits: what a person allowed one wallet (org, network, asset, wallet) to pay.
--   Written only by set_wallet_limit(), as a user of exactly the session's org (an agent key has
--   no user). Never deleted: a wallet is closed by zero limits.
-- * wallet_limit_events: one row per call of set_wallet_limit(), before and after; append-only.
-- * wallet_spend, wallet_spend_events: one row per x402.payment action that passed wallet_hold(),
--   then HELD → at most one of SPENT | RELEASED by wallet_settle(); append-only.
-- Amounts are atomic units of the row's asset, numeric(78,0): never cost, never money (rule 1).
REVOKE ALL ON "wallet_limits", "wallet_limit_events", "wallet_spend", "wallet_spend_events" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON "wallet_limits", "wallet_limit_events", "wallet_spend", "wallet_spend_events" TO levyrail_app;
--> statement-breakpoint
ALTER TABLE "wallet_limits" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "wallet_limit_events" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "wallet_spend" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "wallet_spend_events" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY wallet_limits_read ON "wallet_limits" FOR SELECT TO levyrail_app
  USING (app_org_visible(org_id));
--> statement-breakpoint
CREATE POLICY wallet_limit_events_read ON "wallet_limit_events" FOR SELECT TO levyrail_app
  USING (app_org_visible(org_id));
--> statement-breakpoint
CREATE POLICY wallet_spend_read ON "wallet_spend" FOR SELECT TO levyrail_app
  USING (app_org_visible(org_id));
--> statement-breakpoint
CREATE POLICY wallet_spend_events_read ON "wallet_spend_events" FOR SELECT TO levyrail_app
  USING (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER wallet_limits_no_delete BEFORE DELETE ON "wallet_limits"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER wallet_limits_no_truncate BEFORE TRUNCATE ON "wallet_limits"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER wallet_limit_events_append_only BEFORE UPDATE OR DELETE ON "wallet_limit_events"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER wallet_limit_events_no_truncate BEFORE TRUNCATE ON "wallet_limit_events"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER wallet_spend_append_only BEFORE UPDATE OR DELETE ON "wallet_spend"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER wallet_spend_no_truncate BEFORE TRUNCATE ON "wallet_spend"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER wallet_spend_events_append_only BEFORE UPDATE OR DELETE ON "wallet_spend_events"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER wallet_spend_events_no_truncate BEFORE TRUNCATE ON "wallet_spend_events"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER wallet_spend_same_org BEFORE INSERT ON "wallet_spend"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('action_id:actions');
--> statement-breakpoint
CREATE TRIGGER wallet_spend_events_same_org BEFORE INSERT ON "wallet_spend_events"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('action_id:actions');
--> statement-breakpoint
-- The last net under set_wallet_limit(): a user of exactly org_id (not of its agency).
CREATE FUNCTION guard_wallet_limit_user() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  u uuid := coalesce(to_jsonb(NEW) ->> 'updated_by_user_id', to_jsonb(NEW) ->> 'actor_user_id')::uuid;
BEGIN
  IF (SELECT x.org_id FROM public.users x WHERE x.id = u) IS DISTINCT FROM NEW.org_id THEN
    PERFORM public.reject_cross_org('user');
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER wallet_limits_user BEFORE INSERT OR UPDATE ON "wallet_limits"
  FOR EACH ROW EXECUTE FUNCTION guard_wallet_limit_user();
--> statement-breakpoint
CREATE TRIGGER wallet_limit_events_user BEFORE INSERT ON "wallet_limit_events"
  FOR EACH ROW EXECUTE FUNCTION guard_wallet_limit_user();
--> statement-breakpoint
-- Sets the limits of one wallet of the session's org (app.org_id; never an argument), as a user
-- of exactly that org. The whole row is replaced: a null limit is "no limit of that kind", null
-- recipients is "any recipient", an empty list is "no recipient". Addresses are lower-cased as
-- the adapter does. The network and the asset are checked for form only: the closed list
-- (ADR-009 §2.3) is the caller's, and a row for an asset no payment can name admits nothing.
CREATE FUNCTION set_wallet_limit(p_actor_user uuid, p_network text, p_asset text, p_wallet text,
  p_max_per_payment numeric, p_max_per_day numeric, p_max_per_month numeric,
  p_allowed_recipients text[])
RETURNS public.wallet_limits
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o uuid := public.app_current_org_id();
  v_asset text := lower(p_asset);
  v_wallet text := lower(p_wallet);
  v_recipients text[];
  old public.wallet_limits%ROWTYPE;
  r public.wallet_limits%ROWTYPE;
  v_before jsonb;
BEGIN
  IF o IS NULL OR NOT EXISTS (SELECT 1 FROM public.organizations g WHERE g.id = o) THEN
    RAISE EXCEPTION 'wallet limit: no organization in this session'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_actor_user IS NULL
     OR NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = p_actor_user AND u.org_id = o) THEN
    RAISE EXCEPTION 'wallet limit: the actor is not a user of the organization of this session'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF num_nulls(p_network, p_asset, p_wallet) > 0
     OR p_network !~ '^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,32}$'
     OR v_asset !~ '^0x[0-9a-f]{40}$' OR v_wallet !~ '^0x[0-9a-f]{40}$' THEN
    RAISE EXCEPTION 'wallet limit: invalid_wallet_key: a CAIP-2 network and two 0x addresses of 40 hex digits'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_max_per_payment < 0 OR p_max_per_day < 0 OR p_max_per_month < 0
     OR p_max_per_payment <> trunc(p_max_per_payment) OR p_max_per_day <> trunc(p_max_per_day)
     OR p_max_per_month <> trunc(p_max_per_month)
     OR greatest(p_max_per_payment, p_max_per_day, p_max_per_month) >= 115792089237316195423570985008687907853269984665640564039457584007913129639936 THEN
    RAISE EXCEPTION 'wallet limit: invalid_amount: a limit is an integer from 0 to 2^256 - 1'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_allowed_recipients IS NOT NULL THEN
    IF cardinality(p_allowed_recipients) > 100 OR array_ndims(p_allowed_recipients) > 1
       OR EXISTS (SELECT 1 FROM unnest(p_allowed_recipients) x
                   WHERE x IS NULL OR lower(x) !~ '^0x[0-9a-f]{40}$') THEN
      RAISE EXCEPTION 'wallet limit: invalid_recipients: at most 100 addresses of 0x and 40 hex digits'
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT coalesce(array_agg(lower(x) ORDER BY n), '{}') INTO v_recipients
      FROM unnest(p_allowed_recipients) WITH ORDINALITY AS t(x, n);
    IF (SELECT count(DISTINCT x) FROM unnest(v_recipients) x) <> cardinality(v_recipients) THEN
      RAISE EXCEPTION 'wallet limit: invalid_recipients: a recipient is listed once'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  SELECT l.* INTO old FROM public.wallet_limits l
    WHERE l.org_id = o AND l.network = p_network AND l.asset = v_asset AND l.wallet = v_wallet
    FOR UPDATE;
  IF FOUND THEN
    v_before := to_jsonb(old) - 'org_id' - 'network' - 'asset' - 'wallet' - 'updated_at' - 'updated_by_user_id';
  END IF;
  INSERT INTO public.wallet_limits AS l (org_id, network, asset, wallet, max_per_payment,
      max_per_day, max_per_month, allowed_recipients, updated_at, updated_by_user_id)
    VALUES (o, p_network, v_asset, v_wallet, p_max_per_payment, p_max_per_day, p_max_per_month,
      v_recipients, clock_timestamp(), p_actor_user)
    ON CONFLICT (org_id, network, asset, wallet) DO UPDATE SET
      max_per_payment = EXCLUDED.max_per_payment,
      max_per_day = EXCLUDED.max_per_day,
      max_per_month = EXCLUDED.max_per_month,
      allowed_recipients = EXCLUDED.allowed_recipients,
      updated_at = EXCLUDED.updated_at,
      updated_by_user_id = EXCLUDED.updated_by_user_id
    RETURNING l.* INTO r;
  INSERT INTO public.wallet_limit_events (id, org_id, network, asset, wallet, actor_user_id, before, after, recorded_at)
    VALUES (gen_random_uuid(), o, p_network, v_asset, v_wallet, p_actor_user, v_before,
      to_jsonb(r) - 'org_id' - 'network' - 'asset' - 'wallet' - 'updated_at' - 'updated_by_user_id',
      r.updated_at);
  RETURN r;
END
$$;
--> statement-breakpoint
-- The check at propose (ADR-009 §2.4). Called inside the propose transaction, after the action,
-- its snapshot and its cost hold were written, for a proposal the policy did not deny. Reads the
-- payment from the stored snapshot (never from an argument) and the limits under a row lock; a
-- refusal raises, so the whole proposal rolls back. The message starts with the Problem code:
--   wallet_not_registered: | wallet_recipient_not_allowed: |
--   wallet_limit_exceeded: per_payment | wallet_limit_exceeded: per_day held=<n> | … per_month held=<n>
-- where <n> is what proposals without an outcome hold of that day or month, of this wallet only.
CREATE FUNCTION wallet_hold(p_action uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o uuid := public.app_current_org_id();
  a public.actions%ROWTYPE;
  p jsonb;
  l public.wallet_limits%ROWTYPE;
  v_amount numeric;
  d date;
  m0 date;
  day_total numeric;
  month_total numeric;
  day_held numeric;
  month_held numeric;
  t timestamptz;
BEGIN
  SELECT x.* INTO a FROM public.actions x WHERE x.id = p_action AND x.org_id = o;
  IF NOT FOUND OR a.type <> 'x402.payment' OR a.execution_mode <> 'delegated'
     OR a.policy_decision = 'DENY' OR a.authorization_status <> 'PENDING'
     OR a.execution_status <> 'NOT_STARTED' THEN
    RAISE EXCEPTION 'wallet hold: not a pending x402.payment proposal of this session''s organization'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT s.content -> 'payload' INTO p FROM public.action_snapshots s
    WHERE s.action_id = a.id AND s.org_id = o;
  IF p IS NULL OR jsonb_typeof(p -> 'amount') IS DISTINCT FROM 'string'
     OR (p ->> 'amount') !~ '^[1-9][0-9]{0,77}$' THEN
    RAISE EXCEPTION 'wallet hold: the snapshot has no x402 payment' USING ERRCODE = 'check_violation';
  END IF;
  v_amount := (p ->> 'amount')::numeric;
  SELECT w.* INTO l FROM public.wallet_limits w
    WHERE w.org_id = o AND w.network = p ->> 'network' AND w.asset = p ->> 'asset'
      AND w.wallet = p ->> 'wallet'
    FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'wallet_not_registered: no person has set limits for this wallet'
      USING ERRCODE = 'check_violation';
  END IF;
  -- As the budget's reserve step (0055): the write makes a REPEATABLE READ transaction that
  -- waited for this lock fail instead of counting from a snapshot older than the other hold.
  UPDATE public.wallet_limits w SET updated_at = w.updated_at
    WHERE w.org_id = l.org_id AND w.network = l.network AND w.asset = l.asset AND w.wallet = l.wallet;
  IF l.allowed_recipients IS NOT NULL AND NOT ((p ->> 'pay_to') = ANY (l.allowed_recipients)) THEN
    RAISE EXCEPTION 'wallet_recipient_not_allowed: the recipient is not on the wallet''s list'
      USING ERRCODE = 'check_violation';
  END IF;
  IF v_amount > l.max_per_payment THEN
    RAISE EXCEPTION 'wallet_limit_exceeded: per_payment' USING ERRCODE = 'check_violation';
  END IF;
  -- One instant, taken after the lock: it names the UTC day and month this amount counts in.
  t := clock_timestamp();
  d := (t AT TIME ZONE 'UTC')::date;
  m0 := date_trunc('month', d::timestamp)::date;
  SELECT coalesce(sum(x.counted) FILTER (WHERE x.counted_day = d), 0), coalesce(sum(x.counted), 0),
         coalesce(sum(x.amount) FILTER (WHERE x.counted_day = d AND x.kind IS NULL), 0),
         coalesce(sum(x.amount) FILTER (WHERE x.kind IS NULL), 0)
    INTO day_total, month_total, day_held, month_held
    FROM (SELECT s.counted_day, s.amount, e.kind, coalesce(e.counted_amount, s.amount) AS counted
            FROM public.wallet_spend s
            LEFT JOIN public.wallet_spend_events e ON e.action_id = s.action_id AND e.kind <> 'HELD'
           WHERE s.org_id = l.org_id AND s.network = l.network AND s.asset = l.asset
             AND s.wallet = l.wallet AND s.counted_day >= m0
             AND s.counted_day < (m0 + interval '1 month')::date) x
   WHERE x.kind IS DISTINCT FROM 'RELEASED';
  IF day_total + v_amount > l.max_per_day THEN
    RAISE EXCEPTION 'wallet_limit_exceeded: per_day held=%', day_held USING ERRCODE = 'check_violation';
  END IF;
  IF month_total + v_amount > l.max_per_month THEN
    RAISE EXCEPTION 'wallet_limit_exceeded: per_month held=%', month_held USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO public.wallet_spend (action_id, org_id, network, asset, wallet, pay_to, amount,
      counted_day, limit_snapshot, held_at)
    VALUES (a.id, o, l.network, l.asset, l.wallet, p ->> 'pay_to', v_amount, d,
      jsonb_build_object(
        'max_per_payment', l.max_per_payment::text, 'max_per_day', l.max_per_day::text,
        'max_per_month', l.max_per_month::text,
        'left_today', (l.max_per_day - day_total - v_amount)::text,
        'left_this_month', (l.max_per_month - month_total - v_amount)::text), t);
  INSERT INTO public.wallet_spend_events (id, org_id, action_id, kind, recorded_at)
    VALUES (gen_random_uuid(), o, a.id, 'HELD', t);
END
$$;
--> statement-breakpoint
-- Ends the hold of an action (ADR-009 §2.5), in the transaction of the step that ends the action.
-- Nothing for an action without a wallet_spend row, and nothing when the same outcome is already
-- recorded. The outcome must be what the action's own state says, so a caller cannot free or
-- spend a hold the action still needs: RELEASED when the action will not be paid (denied,
-- rejected, expired, cancelled, invalidated, or execution FAILED), SPENT when execution SUCCEEDED.
-- An UNKNOWN execution keeps its hold (hard rule 5). SPENT counts the approved amount.
CREATE FUNCTION wallet_settle(p_action uuid, p_outcome text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o uuid := public.app_current_org_id();
  a public.actions%ROWTYPE;
  s public.wallet_spend%ROWTYPE;
  done text;
BEGIN
  IF p_outcome IS NULL OR p_outcome NOT IN ('SPENT', 'RELEASED') THEN
    RAISE EXCEPTION 'wallet settle: the outcome is SPENT or RELEASED' USING ERRCODE = 'check_violation';
  END IF;
  SELECT x.* INTO s FROM public.wallet_spend x WHERE x.action_id = p_action AND x.org_id = o
    FOR UPDATE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  SELECT e.kind INTO done FROM public.wallet_spend_events e
    WHERE e.action_id = s.action_id AND e.kind <> 'HELD';
  IF done = p_outcome THEN
    RETURN false;
  END IF;
  SELECT x.* INTO a FROM public.actions x WHERE x.id = s.action_id;
  IF done IS NOT NULL
     OR (p_outcome = 'SPENT' AND a.execution_status <> 'SUCCEEDED')
     OR (p_outcome = 'RELEASED' AND NOT (
           a.execution_status = 'FAILED'
           OR (a.execution_status = 'NOT_STARTED'
               AND a.authorization_status IN ('DENIED', 'REJECTED', 'EXPIRED', 'CANCELLED', 'INVALIDATED')))) THEN
    RAISE EXCEPTION 'wallet settle: % does not follow from the state of the action', p_outcome
      USING ERRCODE = 'restrict_violation';
  END IF;
  INSERT INTO public.wallet_spend_events (id, org_id, action_id, kind, counted_amount, recorded_at)
    VALUES (gen_random_uuid(), o, s.action_id, p_outcome,
      CASE p_outcome WHEN 'SPENT' THEN s.amount END, clock_timestamp());
  RETURN true;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION guard_wallet_limit_user(),
  set_wallet_limit(uuid, text, text, text, numeric, numeric, numeric, text[]),
  wallet_hold(uuid), wallet_settle(uuid, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION
  set_wallet_limit(uuid, text, text, text, numeric, numeric, numeric, text[]),
  wallet_hold(uuid), wallet_settle(uuid, text) TO levyrail_app;
