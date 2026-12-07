-- x402 wallet limits, the re-check (ADR-009 §2.4a; docs/debut/f6-x402-wallet-limit-spec.md §4,
-- §7 item 10). The check at propose alone would let a proposal held earlier be approved and paid
-- after a person lowered the limit, removed its recipient or closed the wallet. No table changes.

-- The limit row as it is NOW, under the same row lock as wallet_hold(), against the hold of an
-- x402.payment action of the session's org. NULL: the action may go on (or is not an
-- x402.payment). 'wallet_limit_changed': the recipient is no longer allowed, the amount is above
-- the per-payment limit, or the wallet is closed (a limit of zero: it may pay nothing). The day
-- and month totals are not compared again: this amount is already counted in them. An
-- x402.payment without a live hold never goes on: 'wallet_hold_missing'.
-- Reads only; the caller invalidates the action (the decision) or refuses the token.
CREATE FUNCTION wallet_recheck(p_action uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o uuid := public.app_current_org_id();
  a public.actions%ROWTYPE;
  s public.wallet_spend%ROWTYPE;
  l public.wallet_limits%ROWTYPE;
BEGIN
  SELECT x.* INTO a FROM public.actions x WHERE x.id = p_action AND x.org_id = o;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'wallet recheck: no such action in this session''s organization'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF a.type <> 'x402.payment' THEN
    RETURN NULL;
  END IF;
  SELECT x.* INTO s FROM public.wallet_spend x WHERE x.action_id = a.id;
  IF NOT FOUND OR EXISTS (SELECT 1 FROM public.wallet_spend_events e
                           WHERE e.action_id = a.id AND e.kind <> 'HELD') THEN
    RETURN 'wallet_hold_missing';
  END IF;
  SELECT w.* INTO l FROM public.wallet_limits w
    WHERE w.org_id = s.org_id AND w.network = s.network AND w.asset = s.asset AND w.wallet = s.wallet
    FOR UPDATE;
  IF (l.allowed_recipients IS NOT NULL AND NOT (s.pay_to = ANY (l.allowed_recipients)))
     OR s.amount > l.max_per_payment
     OR l.max_per_payment = 0 OR l.max_per_day = 0 OR l.max_per_month = 0 THEN
    RETURN 'wallet_limit_changed';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
-- The last net under the token issue: whatever the caller did or forgot, no execution token is
-- written for an x402.payment whose re-check does not pass. issue_execution_token() (0052) holds
-- the action's row lock here and maps the message prefix to `409 action_not_executable`.
CREATE FUNCTION check_execution_token_wallet() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  refusal text;
BEGIN
  IF (SELECT x.type FROM public.actions x WHERE x.id = NEW.action_id) = 'x402.payment' THEN
    refusal := public.wallet_recheck(NEW.action_id);
    IF refusal IS NOT NULL THEN
      RAISE EXCEPTION 'action_not_executable: %', refusal USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER execution_tokens_wallet BEFORE INSERT ON "execution_tokens"
  FOR EACH ROW EXECUTE FUNCTION check_execution_token_wallet();
--> statement-breakpoint
REVOKE ALL ON FUNCTION wallet_recheck(uuid), check_execution_token_wallet() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION wallet_recheck(uuid) TO levyrail_app;
