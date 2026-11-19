ALTER TABLE "payout_items" DROP CONSTRAINT "payout_items_settlement_id_key";--> statement-breakpoint
CREATE INDEX "payout_items_settlement_idx" ON "payout_items" USING btree ("settlement_id");--> statement-breakpoint
ALTER TABLE "payout_items" ADD CONSTRAINT "payout_items_payout_id_settlement_id_key" UNIQUE("payout_id","settlement_id");
--> statement-breakpoint
-- Founder decision 2026-11-19: a settlement belongs to at most one payout that has NOT failed.
-- A payout is all rows of one (org, provider, payout_ref); its state is its latest row. When that
-- is `failed`, its settlements may be put into a new payout. Nothing is removed (append-only).
CREATE OR REPLACE FUNCTION payout_state(o uuid, prov text, ref text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT kind FROM payouts WHERE org_id = o AND provider = prov AND payout_ref = ref
  ORDER BY recorded_at DESC, id DESC LIMIT 1
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION check_payout_item_not_double_paid() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  p payouts%ROWTYPE;
  other text;
BEGIN
  -- Two writers adding the same settlement queue up here.
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.settlement_id::text, 0));
  SELECT * INTO p FROM payouts WHERE id = NEW.payout_id;
  IF payout_state(p.org_id, p.provider, p.payout_ref) = 'failed' THEN
    RAISE EXCEPTION 'payout %/% has failed: put the settlement into a new payout', p.provider, p.payout_ref
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT q.provider || '/' || q.payout_ref INTO other
    FROM payout_items i JOIN payouts q ON q.id = i.payout_id
    WHERE i.settlement_id = NEW.settlement_id
      AND payout_state(q.org_id, q.provider, q.payout_ref) <> 'failed'
    LIMIT 1;
  IF other IS NOT NULL THEN
    RAISE EXCEPTION 'settlement % already belongs to payout %, which has not failed', NEW.settlement_id, other
      USING ERRCODE = 'unique_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER payout_items_not_double_paid BEFORE INSERT ON "payout_items"
  FOR EACH ROW EXECUTE FUNCTION check_payout_item_not_double_paid();
