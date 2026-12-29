-- ADR-034 §9 point 2 (R4-6), held until it is accepted: the channel of a confirmation is a stored column,
-- not derived from the party when it is read. The signed bytes of a row written before stay the same, also
-- when it is signed again after a key's revocation, whatever the writer says later.
-- The column is made as a generated one, so each row that exists gets the value it is signed with today
-- without an UPDATE (hard rule 3), and is then an ordinary column with those values.
ALTER TABLE "receipt_confirmations" ADD COLUMN "channel" text NOT NULL
  GENERATED ALWAYS AS (CASE "party" WHEN 'agency' THEN 'session' ELSE 'email_link' END) STORED;--> statement-breakpoint
ALTER TABLE "receipt_confirmations" ALTER COLUMN "channel" DROP EXPRESSION;--> statement-breakpoint
ALTER TABLE "receipt_confirmations" ADD CONSTRAINT "receipt_confirmations_channel" CHECK (CASE "receipt_confirmations"."party" WHEN 'agency' THEN "receipt_confirmations"."channel" = 'session' WHEN 'client' THEN "receipt_confirmations"."channel" IN ('email_link', 'agency_registered_email') END);--> statement-breakpoint
-- The one place that says which channel a new row has: no function names one. A row that comes with its
-- channel is a copy of an old row (a restore, a replica) and keeps it, for its signed bytes. A client's
-- becomes `agency_registered_email` in a later migration, after the release of both SDKs that verify it.
CREATE FUNCTION receipt_confirmations_channel() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  NEW.channel := coalesce(NEW.channel, CASE NEW.party WHEN 'agency' THEN 'session' ELSE 'email_link' END);
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION receipt_confirmations_channel() FROM PUBLIC;--> statement-breakpoint
CREATE TRIGGER receipt_confirmations_channel BEFORE INSERT ON "receipt_confirmations"
  FOR EACH ROW EXECUTE FUNCTION receipt_confirmations_channel();--> statement-breakpoint
-- Also in a session that switches the triggers off (a restore, a repair by hand): no row without a channel.
ALTER TABLE "receipt_confirmations" ENABLE ALWAYS TRIGGER receipt_confirmations_channel;--> statement-breakpoint
-- 0175's body; only `channel` is read from the row.
CREATE OR REPLACE FUNCTION confirmation_payload_core(p_confirmation uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  c public.receipt_confirmations%ROWTYPE;
BEGIN
  SELECT * INTO c FROM public.receipt_confirmations x WHERE x.id = p_confirmation;
  IF NOT FOUND OR c.receipt_payload_sha256 IS NULL THEN
    RAISE EXCEPTION 'confirmation_payload_core: no confirmation with its receipt hash'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN pg_catalog.jsonb_build_object(
    'schema', 'levyrail.confirmation.v1',
    'confirmation_id', c.id::text,
    'receipt_kind', CASE WHEN c.action_id IS NULL THEN 'verification' ELSE 'action' END,
    'receipt_id', coalesce(c.action_id, c.verification_id)::text,
    'receipt_version', c.receipt_version,
    'receipt_payload_sha256', pg_catalog.encode(c.receipt_payload_sha256, 'hex'),
    'as', c.party,
    'channel', c.channel,
    'withdraws', c.withdraws::text,
    'confirmed_at', public.receipt_time(c.confirmed_at));
END
$$;
