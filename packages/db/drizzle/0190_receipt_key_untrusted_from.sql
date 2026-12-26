-- ADR-023 §4.3 and §6 (#1401): a revoked receipt key carries `untrusted_from`, the earliest time its
-- private key may have been in other hands. The public key list and the evidence packs need it to show a
-- revoked key at all, and a verifier compares an on-chain anchor with it, never with revoked_at.
ALTER TABLE "receipt_signing_keys" ADD COLUMN "untrusted_from" timestamp with time zone;
--> statement-breakpoint
-- A key revoked before this migration: nobody said when it leaked, so it was never safe (ADR-023 §6). The
-- guard allows no such write, so it is off for this one statement, inside the migration's transaction.
ALTER TABLE receipt_signing_keys DISABLE TRIGGER receipt_signing_keys_guard;
--> statement-breakpoint
UPDATE receipt_signing_keys SET untrusted_from = created_at WHERE revoked_at IS NOT NULL AND untrusted_from IS NULL;
--> statement-breakpoint
ALTER TABLE receipt_signing_keys ENABLE TRIGGER receipt_signing_keys_guard;
--> statement-breakpoint
ALTER TABLE "receipt_signing_keys" ADD CONSTRAINT "receipt_signing_keys_untrusted_from" CHECK (("receipt_signing_keys"."revoked_at" IS NULL) = ("receipt_signing_keys"."untrusted_from" IS NULL) AND ("receipt_signing_keys"."untrusted_from" IS NULL OR "receipt_signing_keys"."untrusted_from" BETWEEN "receipt_signing_keys"."created_at" AND "receipt_signing_keys"."revoked_at"));
--> statement-breakpoint
-- 0114's guard, and untrusted_from, which is set with revoked_at and only then: the revocation's own time
-- for a lost key; for another reason the time given, or the key's created_at when none is.
CREATE OR REPLACE FUNCTION receipt_signing_keys_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE'
     AND (pg_catalog.to_jsonb(NEW) - 'retired_at' - 'revoked_at' - 'revoke_reason' - 'untrusted_from')
         = (pg_catalog.to_jsonb(OLD) - 'retired_at' - 'revoked_at' - 'revoke_reason' - 'untrusted_from')
     AND (OLD.retired_at IS NULL OR NEW.retired_at IS NOT DISTINCT FROM OLD.retired_at)
     AND (NEW.revoked_at IS NOT NULL OR NEW.untrusted_from IS NULL)
     AND (OLD.revoked_at IS NULL
          OR (NEW.revoked_at IS NOT DISTINCT FROM OLD.revoked_at
              AND NEW.revoke_reason IS NOT DISTINCT FROM OLD.revoke_reason
              AND NEW.untrusted_from IS NOT DISTINCT FROM OLD.untrusted_from)) THEN
    IF OLD.retired_at IS NULL AND NEW.retired_at IS NOT NULL THEN
      NEW.retired_at := pg_catalog.statement_timestamp();
    END IF;
    IF OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL THEN
      NEW.revoked_at := pg_catalog.statement_timestamp();
      NEW.untrusted_from := CASE WHEN NEW.revoke_reason = 'lost' THEN NEW.revoked_at
                                 ELSE coalesce(NEW.untrusted_from, NEW.created_at) END;
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'receipt_signing_keys: only retired_at and revoked_at (with its reason) may be set, once; % is not allowed', TG_OP
    USING ERRCODE = 'insufficient_privilege';
END
$$;
--> statement-breakpoint
-- ADR-023 §6. Set once: revoking a revoked key changes nothing and returns the row. A null time means that
-- nobody can say when: the guard then takes the key's created_at, or for a lost key the revocation's time.
CREATE FUNCTION revoke_receipt_signing_key(p_kid text, p_reason text, p_untrusted_from timestamptz)
RETURNS receipt_signing_keys
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  k public.receipt_signing_keys%ROWTYPE;
BEGIN
  SELECT * INTO k FROM public.receipt_signing_keys s WHERE s.kid = p_kid FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'receipt_signing_keys: unknown kid' USING ERRCODE = 'no_data_found';
  END IF;
  IF k.revoked_at IS NOT NULL THEN
    RETURN k;
  END IF;
  IF p_untrusted_from IS NOT NULL THEN
    IF p_reason = 'lost' THEN
      RAISE EXCEPTION 'receipt_signing_keys: a lost key takes no time: it is untrusted from its revocation'
        USING ERRCODE = 'invalid_parameter_value';
    ELSIF p_untrusted_from < k.created_at THEN
      RAISE EXCEPTION 'receipt_signing_keys: untrusted_from is before the key was added; give no time to use created_at'
        USING ERRCODE = 'invalid_parameter_value';
    ELSIF p_untrusted_from > pg_catalog.statement_timestamp() THEN
      RAISE EXCEPTION 'receipt_signing_keys: untrusted_from is in the future' USING ERRCODE = 'invalid_parameter_value';
    END IF;
  END IF;
  UPDATE public.receipt_signing_keys s
     SET revoked_at = pg_catalog.statement_timestamp(), revoke_reason = p_reason, untrusted_from = p_untrusted_from
   WHERE s.kid = p_kid
  RETURNING * INTO k;
  RETURN k;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION revoke_receipt_signing_key(text, text, timestamptz) FROM PUBLIC;
--> statement-breakpoint
-- The form of 0114 stays for its callers: nobody said when.
CREATE OR REPLACE FUNCTION revoke_receipt_signing_key(p_kid text, p_reason text)
RETURNS receipt_signing_keys
LANGUAGE sql SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT * FROM public.revoke_receipt_signing_key(p_kid, p_reason, NULL::timestamptz);
$$;
