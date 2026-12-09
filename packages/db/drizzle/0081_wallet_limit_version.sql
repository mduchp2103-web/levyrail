ALTER TABLE "wallet_limits" ADD COLUMN "version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "wallet_limits" ADD CONSTRAINT "wallet_limits_version" CHECK ("wallet_limits"."version" >= 1);
--> statement-breakpoint
-- Hand-written from here (ADR-009a §2.1 to §2.3, issue #958).
-- * wallet_limits.version: 1 for a new row, +1 on every save, in the transaction of its
--   wallet_limit_events row. Rows that exist start at 1. The event's before/after are the row
--   as JSON, so they now hold the old and the new version.
-- * set_wallet_limit gains p_if_version: an integer replaces the row only from that version,
--   under the row's lock; null creates the row only. Any other case raises
--   'wallet limit: version_conflict: …' and writes nothing: no row, no event, no version.
--   The existing refusals (invalid_wallet_key, invalid_amount, invalid_recipients) come first.
--   The DO UPDATE upsert of 0060 is gone: no call replaces a row without naming its version.
-- * The erasure of an account closes a wallet without moving its version (erasure_apply is not
--   changed): after it no session of the org is left to save from an old form.
DROP FUNCTION set_wallet_limit(uuid, text, text, text, numeric, numeric, numeric, text[]);
--> statement-breakpoint
CREATE FUNCTION set_wallet_limit(p_actor_user uuid, p_network text, p_asset text, p_wallet text,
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
REVOKE ALL ON FUNCTION set_wallet_limit(uuid, text, text, text, numeric, numeric, numeric, text[], integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION set_wallet_limit(uuid, text, text, text, numeric, numeric, numeric, text[], integer) TO levyrail_app;
