-- Hand-written (docs/debut/f2-chat-approval-spec.md §2, §4, §6; interface #278 7556917588 and
-- 7557708109; issue #947). No table changes.
-- * A Slack identity: external_id is '<team_id>:<user_id>' as Slack's signed request names
--   them, destination is the direct-message conversation ('D…', the only private Slack chat).
-- * redeem_chat_link_code: a Slack code links only when the code's org has a live installation
--   of that team. Otherwise the answer is `invalid`, counted like a wrong code, and the code is
--   NOT used up (its owner may still redeem it from the right workspace).
-- * resolve_chat_press: Slack answers a row only when the prompt's org has a live installation
--   of the identity's team; else nothing, counted as a refusal.
-- As in 0074, plus Slack.
CREATE OR REPLACE FUNCTION redeem_chat_link_code(p_provider text, p_external_id text, p_destination text, p_label text, p_code_hmac text)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  t timestamptz := clock_timestamp();
  h timestamptz := date_trunc('hour', clock_timestamp());
  who text := encode(sha256(convert_to(p_provider || ':' || p_external_id, 'UTF8')), 'hex');
  code public.chat_link_codes%ROWTYPE;
  ok boolean;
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
     OR coalesce((SELECT x.wrong FROM public.chat_link_throttle x WHERE x.scope = 'global' AND x.hour = h), 0) >= 200 THEN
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
    INSERT INTO public.chat_link_throttle AS x (scope, hour, wrong) VALUES (who, h, 1), ('global', h, 1)
      ON CONFLICT (scope, hour) DO UPDATE SET wrong = x.wrong + 1;
    RETURN 'invalid';
  END IF;
  UPDATE public.chat_link_codes l SET used_at = t WHERE l.id = code.id;
  INSERT INTO public.chat_identities (id, org_id, user_id, provider, external_id, destination, destination_label, state, linked_at)
    VALUES (gen_random_uuid(), code.org_id, code.user_id, p_provider, p_external_id, p_destination, p_label, 'pending', t);
  RETURN 'pending';
END
$$;
--> statement-breakpoint
-- As in 0077, plus Slack: the identity's team must be a live installation of the prompt's org.
CREATE OR REPLACE FUNCTION resolve_chat_press(p_prompt uuid, p_provider text, p_external_id text)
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
       AND p_provider IN ('telegram', 'slack') AND p.provider = p_provider AND i.provider = p_provider
       AND i.external_id = p_external_id AND i.state = 'live'
       AND (p_provider <> 'slack'
            OR EXISTS (SELECT 1 FROM public.slack_installations s
                        WHERE s.org_id = p.org_id AND s.revoked_at IS NULL
                          AND s.team_id = split_part(i.external_id, ':', 1)));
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
