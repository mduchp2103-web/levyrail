-- F16-61 (ADR-010 §2.8 and §2.9): set_wallet_limit (0081) passes the erasure gate before it locks the wallet.
-- It passed the gate only at its event, after it had locked the row, while an erasure holds the gate
-- and then closes the wallets: the two ended each other in a deadlock. A save that had waited could
-- also write after the erasure, a new wallet or a limit that is no longer zero: it is refused now, as
-- the other content of an erased org is (LRE01). wallet_recheck (0205) passes the gate first too: the
-- token of a payment locked the wallet before its first pass. Nothing else of the two changes; grants stay (REPLACE).
CREATE OR REPLACE FUNCTION set_wallet_limit(p_actor_user uuid, p_network text, p_asset text, p_wallet text,
  p_max_per_payment numeric, p_max_per_day numeric, p_max_per_month numeric,
  p_allowed_recipients text[], p_if_version integer)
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
  -- 0206: the erasure gate before the wallet's row, and nothing for an erased org.
  IF public.erasure_pass(o) IS NOT NULL THEN
    RAISE EXCEPTION 'content_erased: the content of this organization was erased; a wallet limit is not saved'
      USING ERRCODE = 'LRE01';
  END IF;
  -- 0081 (ADR-009a §2.2, §2.3): the version is settled before anything is written.
  IF p_if_version IS NOT NULL THEN
    -- Replace: under the row's lock, only from the version the save was made from.
    SELECT l.* INTO old FROM public.wallet_limits l
      WHERE l.org_id = o AND l.network = p_network AND l.asset = v_asset AND l.wallet = v_wallet
      FOR UPDATE;
    IF NOT FOUND OR old.version IS DISTINCT FROM p_if_version THEN
      RAISE EXCEPTION 'wallet limit: version_conflict: the stored limit is not the one this save was made from'
        USING ERRCODE = 'check_violation';
    END IF;
    v_before := to_jsonb(old) - 'org_id' - 'network' - 'asset' - 'wallet' - 'updated_at' - 'updated_by_user_id';
    UPDATE public.wallet_limits l SET
        max_per_payment = p_max_per_payment,
        max_per_day = p_max_per_day,
        max_per_month = p_max_per_month,
        allowed_recipients = v_recipients,
        updated_at = clock_timestamp(),
        updated_by_user_id = p_actor_user,
        version = l.version + 1
      WHERE l.org_id = o AND l.network = p_network AND l.asset = v_asset AND l.wallet = v_wallet
      RETURNING l.* INTO r;
  ELSE
    -- Create only: the unique key is where two creates meet, and one of them inserts.
    INSERT INTO public.wallet_limits AS l (org_id, network, asset, wallet, max_per_payment,
        max_per_day, max_per_month, allowed_recipients, updated_at, updated_by_user_id, version)
      VALUES (o, p_network, v_asset, v_wallet, p_max_per_payment, p_max_per_day, p_max_per_month,
        v_recipients, clock_timestamp(), p_actor_user, 1)
      ON CONFLICT (org_id, network, asset, wallet) DO NOTHING
      RETURNING l.* INTO r;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'wallet limit: version_conflict: this wallet already has a limit'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  INSERT INTO public.wallet_limit_events (id, org_id, network, asset, wallet, actor_user_id, before, after, recorded_at)
    VALUES (gen_random_uuid(), o, p_network, v_asset, v_wallet, p_actor_user, v_before,
      to_jsonb(r) - 'org_id' - 'network' - 'asset' - 'wallet' - 'updated_at' - 'updated_by_user_id',
      r.updated_at);
  RETURN r;
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION wallet_recheck(p_action uuid) RETURNS text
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
  -- 0206: the erasure gate before both. It decides nothing here: an erased org is locked, and the kill switch refuses its token.
  PERFORM public.erasure_pass(o);
  -- 0205: the budget of the action's hold first, as start_call and release_hold lock it.
  PERFORM 1 FROM public.budgets bu
    JOIN public.cost_reservations cr ON cr.budget_id = bu.id
    JOIN public.model_operations op ON op.id = cr.operation_id
    WHERE op.action_id = a.id AND op.org_id = o FOR UPDATE OF bu;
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
