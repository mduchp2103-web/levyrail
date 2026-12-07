CREATE TABLE "x402_reports" (
	"report_id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"action_id" uuid NOT NULL,
	"network" text NOT NULL,
	"asset" text NOT NULL,
	"payer" text NOT NULL,
	"pay_to" text NOT NULL,
	"amount" numeric(78,0) NOT NULL,
	"transaction" text NOT NULL,
	"mismatch" text[] NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "x402_reports_action_id_unique" UNIQUE("action_id"),
	CONSTRAINT "x402_reports_network" CHECK ("x402_reports"."network" ~ '^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,32}$'),
	CONSTRAINT "x402_reports_addresses" CHECK ("x402_reports"."asset" ~ '^0x[0-9a-f]{40}$' AND "x402_reports"."payer" ~ '^0x[0-9a-f]{40}$' AND "x402_reports"."pay_to" ~ '^0x[0-9a-f]{40}$'),
	CONSTRAINT "x402_reports_amount" CHECK ("x402_reports"."amount" >= 0 AND "x402_reports"."amount" <= 115792089237316195423570985008687907853269984665640564039457584007913129639935),
	CONSTRAINT "x402_reports_transaction" CHECK ("x402_reports"."transaction" ~ '^[!-~]{1,255}$'),
	CONSTRAINT "x402_reports_mismatch" CHECK ("x402_reports"."mismatch" <@ ARRAY['network', 'asset', 'payer', 'pay_to', 'amount'])
);
--> statement-breakpoint
ALTER TABLE "anomaly_alerts" DROP CONSTRAINT "anomaly_alerts_rule_known";--> statement-breakpoint
ALTER TABLE "anomaly_alerts" DROP CONSTRAINT "anomaly_alerts_subject";--> statement-breakpoint
ALTER TABLE "anomaly_alerts" DROP CONSTRAINT "anomaly_alerts_no_switch_for_overage";--> statement-breakpoint
ALTER TABLE "anomaly_alerts" ADD COLUMN "action_id" uuid;--> statement-breakpoint
ALTER TABLE "x402_reports" ADD CONSTRAINT "x402_reports_report_id_execution_reports_id_fk" FOREIGN KEY ("report_id") REFERENCES "public"."execution_reports"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "x402_reports" ADD CONSTRAINT "x402_reports_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "x402_reports" ADD CONSTRAINT "x402_reports_action_id_wallet_spend_action_id_fk" FOREIGN KEY ("action_id") REFERENCES "public"."wallet_spend"("action_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "anomaly_alerts" ADD CONSTRAINT "anomaly_alerts_action_id_actions_id_fk" FOREIGN KEY ("action_id") REFERENCES "public"."actions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "anomaly_alerts" ADD CONSTRAINT "anomaly_alerts_action" CHECK (("anomaly_alerts"."rule" = 'x402_report_mismatch') = ("anomaly_alerts"."action_id" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "anomaly_alerts" ADD CONSTRAINT "anomaly_alerts_rule_known" CHECK ("anomaly_alerts"."rule" IN ('spend_rate', 'failure_burst', 'overage', 'x402_report_mismatch'));--> statement-breakpoint
ALTER TABLE "anomaly_alerts" ADD CONSTRAINT "anomaly_alerts_subject" CHECK (CASE "anomaly_alerts"."rule"
        WHEN 'failure_burst' THEN "anomaly_alerts"."api_key_id" IS NOT NULL AND "anomaly_alerts"."budget_id" IS NULL
        WHEN 'x402_report_mismatch' THEN "anomaly_alerts"."api_key_id" IS NOT NULL AND "anomaly_alerts"."budget_id" IS NULL
        ELSE "anomaly_alerts"."api_key_id" IS NULL AND "anomaly_alerts"."budget_id" IS NOT NULL END);--> statement-breakpoint
ALTER TABLE "anomaly_alerts" ADD CONSTRAINT "anomaly_alerts_no_switch_for_overage" CHECK ("anomaly_alerts"."rule" NOT IN ('overage', 'x402_report_mismatch') OR "anomaly_alerts"."kill_switch_id" IS NULL);
--> statement-breakpoint
-- x402 payments, the report (ADR-009 §2.6; docs/debut/f6-x402-wallet-limit-spec.md §5, §7 items
-- 9 and 11). x402_reports holds what the agent said it paid, one row per result report that
-- carried the block; append-only, written only by the trigger of execution_reports below.
-- anomaly_alerts gains the rule x402_report_mismatch (alert only: no switch) and action_id.
REVOKE ALL ON "x402_reports" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON "x402_reports" TO levyrail_app;
--> statement-breakpoint
ALTER TABLE "x402_reports" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY x402_reports_read ON "x402_reports" FOR SELECT TO levyrail_app
  USING (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER x402_reports_append_only BEFORE UPDATE OR DELETE ON "x402_reports"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER x402_reports_no_truncate BEFORE TRUNCATE ON "x402_reports"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER x402_reports_same_org BEFORE INSERT ON "x402_reports"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('report_id:execution_reports', 'action_id:actions');
--> statement-breakpoint
CREATE TRIGGER anomaly_alerts_action_same_org BEFORE INSERT ON "anomaly_alerts"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('action_id:actions');
--> statement-breakpoint
-- The block reaches the database as the transaction-local setting levyrail.x402_report (JSON, or
-- empty), set by the caller right before report_execution_result(): the report function (0056)
-- is unchanged, and the block is stored only together with a report row it accepted (token,
-- key and idempotency already checked). A replay inserts no report row, so nothing is stored
-- twice. The setting is untrusted input: its form is checked here and by the table.
-- Fields that differ from the approved payment are named in `mismatch`; another network, asset,
-- payer or recipient also records an alert in the same transaction (money that went elsewhere
-- is not only a list on a receipt). The alert never turns a kill switch on.
CREATE FUNCTION store_x402_report() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  raw text := current_setting('levyrail.x402_report', true);
  b jsonb;
  s public.wallet_spend%ROWTYPE;
  m text[] := '{}';
  k text;
  t timestamptz;
BEGIN
  IF raw IS NULL OR raw = '' THEN
    RETURN NULL;
  END IF;
  PERFORM set_config('levyrail.x402_report', '', true);  -- one report, one block
  b := raw::jsonb;
  SELECT x.* INTO s FROM public.wallet_spend x WHERE x.action_id = NEW.action_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'x402_report: only an x402.payment action carries the block'
      USING ERRCODE = 'check_violation';
  END IF;
  IF jsonb_typeof(b) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'x402_report: the block is an object' USING ERRCODE = 'check_violation';
  END IF;
  FOREACH k IN ARRAY ARRAY['network', 'asset', 'payer', 'pay_to', 'amount', 'transaction'] LOOP
    IF jsonb_typeof(b -> k) IS DISTINCT FROM 'string' THEN
      RAISE EXCEPTION 'x402_report: % is a string', k USING ERRCODE = 'check_violation';
    END IF;
  END LOOP;
  IF (b ->> 'amount') !~ '^(0|[1-9][0-9]{0,77})$' THEN
    RAISE EXCEPTION 'x402_report: amount is a canonical decimal string' USING ERRCODE = 'check_violation';
  END IF;
  IF b ->> 'network' <> s.network THEN m := m || 'network'::text; END IF;
  IF lower(b ->> 'asset') <> s.asset THEN m := m || 'asset'::text; END IF;
  IF lower(b ->> 'payer') <> s.wallet THEN m := m || 'payer'::text; END IF;
  IF lower(b ->> 'pay_to') <> s.pay_to THEN m := m || 'pay_to'::text; END IF;
  IF (b ->> 'amount')::numeric <> s.amount THEN m := m || 'amount'::text; END IF;
  t := clock_timestamp();
  INSERT INTO public.x402_reports (report_id, org_id, action_id, network, asset, payer, pay_to,
      amount, transaction, mismatch, recorded_at)
    VALUES (NEW.id, NEW.org_id, NEW.action_id, b ->> 'network', lower(b ->> 'asset'),
      lower(b ->> 'payer'), lower(b ->> 'pay_to'), (b ->> 'amount')::numeric, b ->> 'transaction', m, t);
  IF m && ARRAY['network', 'asset', 'payer', 'pay_to'] THEN
    INSERT INTO public.anomaly_alerts (id, org_id, rule, api_key_id, action_id, window_start,
        window_end, observed, threshold, recorded_at)
      VALUES (gen_random_uuid(), NEW.org_id, 'x402_report_mismatch', NEW.api_key_id, NEW.action_id,
        s.held_at, greatest(t, s.held_at + interval '1 microsecond'), 1, 1, t);
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER execution_reports_x402 AFTER INSERT ON "execution_reports"
  FOR EACH ROW EXECUTE FUNCTION store_x402_report();
--> statement-breakpoint
-- wallet_settle() (amends 0060; the change is marked 0062): what a SPENT hold counts. Atomic
-- amounts are comparable only within one asset of one wallet: when the report names the approved
-- network, asset and payer, the count is the larger of the approved and the reported amount
-- (never below what was approved; a higher amount may put the day over its limit, which is
-- recorded, not refused). In every other case, and without a report block, the approved amount.
CREATE OR REPLACE FUNCTION wallet_settle() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  s public.wallet_spend%ROWTYPE;
  a public.actions%ROWTYPE;
  v_outcome text;
  v_counted numeric;
BEGIN
  SELECT x.* INTO s FROM public.wallet_spend x WHERE x.action_id = NEW.action_id;
  IF NOT FOUND OR EXISTS (SELECT 1 FROM public.wallet_spend_events e
                           WHERE e.action_id = s.action_id AND e.kind <> 'HELD') THEN
    RETURN NULL;
  END IF;
  SELECT x.* INTO a FROM public.actions x WHERE x.id = s.action_id;
  v_outcome := CASE
    WHEN a.execution_status = 'SUCCEEDED' THEN 'SPENT'
    WHEN a.execution_status = 'FAILED' THEN 'RELEASED'
    WHEN a.execution_status = 'NOT_STARTED'
         AND a.authorization_status IN ('DENIED', 'REJECTED', 'EXPIRED', 'CANCELLED', 'INVALIDATED')
      THEN 'RELEASED'
  END;
  IF v_outcome IS NULL THEN
    RETURN NULL;
  END IF;
  IF v_outcome = 'SPENT' THEN
    -- 0062
    SELECT greatest(s.amount, r.amount) INTO v_counted FROM public.x402_reports r
      WHERE r.action_id = s.action_id AND r.network = s.network AND r.asset = s.asset
        AND r.payer = s.wallet;
    v_counted := coalesce(v_counted, s.amount);
  END IF;
  INSERT INTO public.wallet_spend_events (id, org_id, action_id, kind, counted_amount, recorded_at)
    VALUES (gen_random_uuid(), s.org_id, s.action_id, v_outcome, v_counted, clock_timestamp());
  RETURN NULL;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION store_x402_report() FROM PUBLIC;
