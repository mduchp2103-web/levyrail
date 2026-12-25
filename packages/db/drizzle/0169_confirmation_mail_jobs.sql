-- ADR-034 §3.2, "The request", step 2: the worker's two steps of a link's e-mail. The worker makes the
-- token, claims with its hash alone, sends, and records what is known.
-- * The claim commits the hash with the attempt before the mail call (hard rule 5). A claimed row reads
--   `unknown` until it is finished and nothing claims it again: a lost answer is never sent twice, and
--   its request stays open until it expires, since that link may have arrived.
-- * Only a send that provably did not happen is tried again, with a new token in place of the old one.
-- * Only a provable permanent failure voids the request, so that the agency can ask again.
-- * Lock order: the outbox row (no other function locks one), the erasure gate, then the request.

-- The name the client reads: the agency's own for this client's reports, else the account's.
CREATE FUNCTION confirmation_agency_name(p_org uuid) RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT coalesce((SELECT b.display_name FROM public.report_branding b WHERE b.org_id = p_org),
                  (SELECT p.name FROM public.organizations c JOIN public.organizations p ON p.id = c.parent_org_id
                    WHERE c.id = p_org))
$$;
--> statement-breakpoint
-- Ends an outbox row that will never be sent, and voids its request if that is still open.
CREATE FUNCTION confirmation_mail_fail(p_request uuid, p_reason text) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  t timestamptz := pg_catalog.clock_timestamp();
BEGIN
  UPDATE public.confirmation_request_mails m SET status = 'failed', reason = p_reason, finished_at = t
   WHERE m.request_id = p_request;
  WITH gone AS (
    UPDATE public.confirmation_requests q SET status = 'voided', closed_at = t
     WHERE q.id = p_request AND q.status = 'open' AND q.expires_at > t RETURNING q.id, q.org_id)
  INSERT INTO public.confirmation_events (id, org_id, type, request_id, occurred_at)
    SELECT pg_catalog.gen_random_uuid(), gone.org_id, 'confirmation.request_voided', gone.id, t FROM gone;
END
$$;
--> statement-breakpoint
-- Takes one due e-mail for the token whose hash is given. No row: nothing is due. `claimed`: the e-mail to
-- send. `ended`: the due one will never be sent (its request is closed, its account is locked, or the
-- org has no agency any more); call again in a new transaction. Never two orgs in one transaction: an
-- erasure takes the gates of its orgs in its own order, and this would hold one while it waits for another.
CREATE FUNCTION claim_confirmation_mail(p_token_hash text)
RETURNS TABLE (outcome text, request_id uuid, org_id uuid, attempt integer, email text, agency_name text,
               withdraws boolean, expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  m public.confirmation_request_mails%ROWTYPE;
  q public.confirmation_requests%ROWTYPE;
  t timestamptz;
  agency text;
  why text;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'claim_confirmation_mail: the SHA-256 of a token' USING ERRCODE = 'check_violation';
  END IF;
  SELECT x.* INTO m FROM public.confirmation_request_mails x
   WHERE x.status IN ('pending', 'retry') AND x.next_attempt_at <= pg_catalog.clock_timestamp()
   ORDER BY x.next_attempt_at, x.request_id LIMIT 1 FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  PERFORM public.erasure_pass(m.org_id);
  SELECT x.* INTO q FROM public.confirmation_requests x WHERE x.id = m.request_id FOR UPDATE;
  t := pg_catalog.clock_timestamp();
  agency := public.confirmation_agency_name(m.org_id);
  why := CASE WHEN q.status <> 'open' OR q.expires_at <= t THEN 'request_closed'
              WHEN public.org_locked(m.org_id) THEN 'account_locked'
              WHEN agency IS NULL THEN 'no_agency' END;
  IF why IS NOT NULL THEN
    PERFORM public.confirmation_mail_fail(q.id, why);
    RETURN QUERY SELECT 'ended'::text, q.id, q.org_id, m.attempt, NULL::text, NULL::text, NULL::boolean, NULL::timestamptz;
    RETURN;
  END IF;
  UPDATE public.confirmation_requests x SET token_hash = p_token_hash WHERE x.id = q.id;
  UPDATE public.confirmation_request_mails x
     SET status = 'unknown', reason = 'no_answer_recorded', attempt = m.attempt + 1, claimed_at = t
   WHERE x.request_id = q.id;
  RETURN QUERY SELECT 'claimed'::text, q.id, q.org_id, m.attempt + 1, q.email, agency,
    EXISTS (SELECT 1 FROM public.confirmation_active(q.org_id, coalesce(q.action_id, q.verification_id), 'client')),
    q.expires_at;
END
$$;
--> statement-breakpoint
-- What is known of exactly this attempt, once: sent, unknown (final), failed (provably refused for good)
-- or retry (provably not sent; the fifth such attempt fails). `stale`: not that attempt, nothing changed.
CREATE FUNCTION finish_confirmation_mail(p_request uuid, p_attempt integer, p_result text, p_reason text,
                                         p_retry_after_seconds integer)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  t timestamptz := pg_catalog.clock_timestamp();
  m public.confirmation_request_mails%ROWTYPE;
BEGIN
  IF p_request IS NULL OR p_attempt IS NULL OR p_result IS NULL
     OR p_result NOT IN ('sent', 'retry', 'unknown', 'failed')
     OR (p_result = 'sent') IS DISTINCT FROM (p_reason IS NULL)
     OR (p_retry_after_seconds IS NOT NULL
         AND (p_result <> 'retry' OR p_retry_after_seconds NOT BETWEEN 0 AND 86400)) THEN
    RAISE EXCEPTION 'finish_confirmation_mail: malformed result' USING ERRCODE = 'check_violation';
  END IF;
  SELECT x.* INTO m FROM public.confirmation_request_mails x
   WHERE x.request_id = p_request AND x.attempt = p_attempt AND x.status = 'unknown' AND x.finished_at IS NULL
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'stale';
  END IF;
  PERFORM public.erasure_pass(m.org_id);
  IF p_result = 'failed' THEN
    PERFORM public.confirmation_mail_fail(m.request_id, p_reason);
  ELSIF p_result = 'retry' AND m.attempt >= 5 THEN
    PERFORM public.confirmation_mail_fail(m.request_id, 'retries_exhausted');
  ELSIF p_result = 'retry' THEN
    UPDATE public.confirmation_request_mails x
       SET status = 'retry', reason = p_reason,
           next_attempt_at = t + greatest(make_interval(secs => 30 * power(4, m.attempt - 1)),
                                          make_interval(secs => coalesce(p_retry_after_seconds, 0)))
     WHERE x.request_id = m.request_id;
  ELSE
    UPDATE public.confirmation_request_mails x SET status = p_result, reason = p_reason, finished_at = t
     WHERE x.request_id = m.request_id;
  END IF;
  RETURN 'recorded';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION confirmation_agency_name(uuid), confirmation_mail_fail(uuid, text),
  claim_confirmation_mail(text), finish_confirmation_mail(uuid, integer, text, text, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION claim_confirmation_mail(text),
  finish_confirmation_mail(uuid, integer, text, text, integer) TO levyrail_worker;
