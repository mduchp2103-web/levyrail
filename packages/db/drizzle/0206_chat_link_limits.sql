-- Hand-written. F13-17 (f2 spec §2 step 3): the hourly count of wrong link codes over all accounts is
-- kept per provider, at most 20,000 instead of 200 for all providers together, so that a few dozen
-- accounts cannot pause linking for everyone, and wrong codes on one provider never pause the other.
-- The count per account stays at 5. A code has 50 bits, so guessing stays out of reach at this rate.
-- The scope `global` stays for the rows written before and for a provider that is not known: its codes
-- are `invalid`, counted there, as before.
-- A count has no reader once its hour is over, and nothing deleted it: now each wrong code, which adds
-- at most two rows, first deletes up to ten that are more than a day old, so the table keeps to about a
-- day of counts and one call does a bounded amount of work (chat_link_throttle_hour_idx).
-- Otherwise the function is 0088's, unchanged; so are the grants (REPLACE).
ALTER TABLE "chat_link_throttle" DROP CONSTRAINT "chat_link_throttle_shape";--> statement-breakpoint
ALTER TABLE "chat_link_throttle" ADD CONSTRAINT "chat_link_throttle_shape" CHECK ("chat_link_throttle"."wrong" >= 1 AND ("chat_link_throttle"."scope" IN ('global', 'global:telegram', 'global:slack') OR "chat_link_throttle"."scope" ~ '^[0-9a-f]{64}$'));--> statement-breakpoint
CREATE INDEX "chat_link_throttle_hour_idx" ON "chat_link_throttle" USING btree ("hour");--> statement-breakpoint
CREATE OR REPLACE FUNCTION redeem_chat_link_code(p_provider text, p_external_id text, p_destination text, p_label text, p_code_hmac text)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  t timestamptz := clock_timestamp();
  h timestamptz := date_trunc('hour', clock_timestamp());
  who text := encode(sha256(convert_to(p_provider || ':' || p_external_id, 'UTF8')), 'hex');
  code public.chat_link_codes%ROWTYPE;
  ok boolean;
  -- 0206: every account of this provider together, apart from the other providers.
  everyone text := CASE WHEN p_provider IN ('telegram', 'slack') THEN 'global:' || p_provider ELSE 'global' END;
BEGIN
  IF p_provider IS NULL OR p_external_id IS NULL OR p_destination IS NULL OR p_label IS NULL OR p_code_hmac IS NULL THEN
    RAISE EXCEPTION 'redeem_chat_link_code: every argument is needed' USING ERRCODE = 'check_violation';
  END IF;
  -- The caller read these from Slack's signed request: another shape is a bug of the caller,
  -- not a guess of a person.
  IF p_provider = 'slack' AND (p_external_id !~ '^T[A-Z0-9]{2,20}:[UW][A-Z0-9]{2,20}$'
                               OR p_destination !~ '^D[A-Z0-9]{8,20}$') THEN
    RAISE EXCEPTION 'redeem_chat_link_code: a Slack account is <team>:<user> and its destination a direct message'
      USING ERRCODE = 'check_violation';
  END IF;
  IF coalesce((SELECT x.wrong FROM public.chat_link_throttle x WHERE x.scope = who AND x.hour = h), 0) >= 5
     OR coalesce((SELECT x.wrong FROM public.chat_link_throttle x WHERE x.scope = everyone AND x.hour = h), 0) >= 20000 THEN
    RETURN 'throttled';
  END IF;
  -- The row lock makes a second redeem of the same code wait and then find it used.
  SELECT l.* INTO code FROM public.chat_link_codes l
    WHERE l.code_hmac = p_code_hmac AND l.provider = p_provider AND l.used_at IS NULL AND l.expires_at > t
    FOR UPDATE;
  ok := FOUND;
  IF ok AND p_provider = 'slack' THEN
    -- The share lock makes a revoke of this installation wait for this link, so that the
    -- revoke also revokes the identity made below.
    PERFORM 1 FROM public.slack_installations i
      WHERE i.org_id = code.org_id AND i.team_id = split_part(p_external_id, ':', 1) AND i.revoked_at IS NULL
      FOR SHARE;
    ok := FOUND;
  END IF;
  IF NOT ok THEN
    -- 0206: a few old counts go; one another call is deleting is left to it.
    DELETE FROM public.chat_link_throttle x
      USING (SELECT y.scope, y.hour FROM public.chat_link_throttle y WHERE y.hour < h - interval '1 day'
               ORDER BY y.hour LIMIT 10 FOR UPDATE SKIP LOCKED) old
      WHERE x.scope = old.scope AND x.hour = old.hour;
    INSERT INTO public.chat_link_throttle AS x (scope, hour, wrong) VALUES (who, h, 1), (everyone, h, 1)
      ON CONFLICT (scope, hour) DO UPDATE SET wrong = x.wrong + 1;
    RETURN 'invalid';
  END IF;
  UPDATE public.chat_link_codes l SET used_at = t WHERE l.id = code.id;
  INSERT INTO public.chat_identities (id, org_id, user_id, provider, external_id, destination, destination_label, state, linked_at)
    VALUES (gen_random_uuid(), code.org_id, code.user_id, p_provider, p_external_id, p_destination, p_label, 'pending', t);
  RETURN 'pending';
END
$$;
