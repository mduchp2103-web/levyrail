-- ADR-034 §4.2: when a receipt's evidence-pack lists are built and signed again. Each row that the lists
-- cover queues the job in its own transaction (rule 3): a signature of the receipt or of one of its
-- confirmations, a confirmation or withdrawal before it is signed, and a publication or its withdrawal (the public list, and the PDF's QR). The anchors
-- come with the anchor leaves of verifications and confirmations (evidence_packs_anchored, a later
-- migration): until then an anchored day asks for no list. A row with no trigger (a cost that is
-- reconciled later, a key's status in jwks.json) makes the pack unsigned at its next download, and that
-- download asks for the job (request_evidence_pack).
--
-- Which receipts have signed lists at all: those that are themselves signed (0117, 0163). A sandbox action
-- is not signed in v1 (ADR-018a §2.5). An action whose execution is open and a verification that is not
-- decided are about to change: the receipt's first signature queues the lists.
CREATE FUNCTION evidence_pack_signable(p_action uuid, p_verification uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM public.actions a WHERE a.id = p_action AND a.sandbox IS FALSE
                    AND a.execution_status IN ('SUCCEEDED', 'FAILED', 'UNKNOWN'))
      OR EXISTS (SELECT 1 FROM public.verifications v WHERE v.id = p_verification AND v.state = 'done')
$$;
--> statement-breakpoint
-- One queued job per receipt and audience. A change that finds one joins it by an UPDATE, not DO NOTHING:
-- the row stays locked until the change commits, so a worker cannot claim the job, build the old list and
-- leave the change with no job. p_change false, a download that asks: it never shortens a job's wait, or
-- every download of a list that cannot be signed would build it again. The audiences go in one order.
-- Lock order: the receipt's row, then the job rows. The insert's reference check locks the receipt's row in
-- any case, but after the job row: a writer that holds the receipt FOR UPDATE and then queues (a signature,
-- a publication) would wait for that job row, and each for the other.
CREATE FUNCTION queue_evidence_packs(p_org uuid, p_action uuid, p_verification uuid,
                                     p_change boolean DEFAULT true) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  who text;
BEGIN
  IF p_action IS NOT NULL THEN
    PERFORM 1 FROM public.actions a WHERE a.id = p_action FOR KEY SHARE;
  ELSE
    PERFORM 1 FROM public.verifications v WHERE v.id = p_verification FOR KEY SHARE;
  END IF;
  IF NOT public.evidence_pack_signable(p_action, p_verification) THEN
    RETURN;
  END IF;
  FOREACH who IN ARRAY ARRAY['private', 'private_withheld', 'public'] LOOP
    -- a verification has no public page yet (§4.2); an action has a public list while it is published
    CONTINUE WHEN who = 'public' AND (SELECT p.public FROM public.receipt_publications p
                                       WHERE p.action_id = p_action ORDER BY p.seq DESC LIMIT 1) IS NOT TRUE;
    INSERT INTO public.evidence_pack_sign_jobs AS j (id, org_id, action_id, verification_id, audience, run_after, created_at)
      VALUES (pg_catalog.gen_random_uuid(), p_org, p_action, p_verification, who, pg_catalog.clock_timestamp(),
              pg_catalog.clock_timestamp())
      ON CONFLICT (coalesce(action_id, verification_id), audience) WHERE status = 'queued'
      DO UPDATE SET run_after = CASE WHEN p_change THEN LEAST(j.run_after, EXCLUDED.run_after) ELSE j.run_after END;
  END LOOP;
END
$$;
--> statement-breakpoint
CREATE FUNCTION evidence_pack_changed() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  a uuid;
  v uuid;
BEGIN
  CASE TG_TABLE_NAME
    WHEN 'confirmation_signatures' THEN
      SELECT c.action_id, c.verification_id INTO a, v
        FROM public.receipt_confirmations c WHERE c.id = NEW.confirmation_id;
    WHEN 'verification_signatures' THEN
      v := NEW.verification_id;
    WHEN 'receipt_confirmations' THEN
      a := NEW.action_id;
      v := NEW.verification_id;
    ELSE
      a := NEW.action_id;
  END CASE;
  PERFORM public.queue_evidence_packs(NEW.org_id, a, v);
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER evidence_pack_changed AFTER INSERT ON "receipt_signatures"
  FOR EACH ROW EXECUTE FUNCTION evidence_pack_changed();
--> statement-breakpoint
CREATE TRIGGER evidence_pack_changed AFTER INSERT ON "verification_signatures"
  FOR EACH ROW EXECUTE FUNCTION evidence_pack_changed();
--> statement-breakpoint
CREATE TRIGGER evidence_pack_changed AFTER INSERT ON "confirmation_signatures"
  FOR EACH ROW EXECUTE FUNCTION evidence_pack_changed();
--> statement-breakpoint
CREATE TRIGGER evidence_pack_changed AFTER INSERT ON "receipt_confirmations"
  FOR EACH ROW EXECUTE FUNCTION evidence_pack_changed();
--> statement-breakpoint
CREATE TRIGGER evidence_pack_changed AFTER INSERT ON "receipt_publications"
  FOR EACH ROW EXECUTE FUNCTION evidence_pack_changed();
--> statement-breakpoint
-- For the pack route, when the rows are no longer those of the stored list or there is no list: queues the
-- jobs of a receipt of exactly the session's org. False when there is no such receipt, when it has no signed
-- list (evidence_pack_signable), when its org is erased, and when a list of it was signed in the last minute:
-- a list that never matches its rows (a defect) then costs one build a minute, not one a download.
CREATE FUNCTION request_evidence_pack(p_kind text, p_receipt uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o uuid := public.app_current_org_id();
  a uuid;
  v uuid;
BEGIN
  IF p_kind = 'action' THEN
    SELECT x.id INTO a FROM public.actions x WHERE x.id = p_receipt AND x.org_id = o;
  ELSIF p_kind = 'verification' THEN
    SELECT x.id INTO v FROM public.verifications x WHERE x.id = p_receipt AND x.org_id = o;
  ELSE
    RAISE EXCEPTION 'request_evidence_pack: a receipt is an action''s or a verification''s'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT public.evidence_pack_signable(a, v) OR EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = o)
     OR EXISTS (SELECT 1 FROM public.evidence_packs p WHERE (p.action_id = a OR p.verification_id = v)
                   AND p.signed_at > pg_catalog.clock_timestamp() - interval '1 minute') THEN
    RETURN false;
  END IF;
  PERFORM public.queue_evidence_packs(o, a, v, false);
  RETURN true;
END
$$;
--> statement-breakpoint
-- Whether a list of a receipt of the session's org waits to be built. The job commits with the change, so
-- this is exact for every change that queues one: while it is true the stored list, its signature and above all its PDF may show what is no
-- longer so (§4.3), even when every other file is the same.
CREATE FUNCTION evidence_pack_pending(p_kind text, p_receipt uuid, p_audience text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM public.evidence_pack_sign_jobs j
                  WHERE j.org_id = public.app_current_org_id() AND j.audience = p_audience
                    AND coalesce(j.action_id, j.verification_id) = p_receipt
                    AND p_kind = CASE WHEN j.action_id IS NULL THEN 'verification' ELSE 'action' END
                    AND j.status IN ('queued', 'claimed'))
$$;
--> statement-breakpoint
-- As claim_confirmation_sign_job, and never two live claims of one receipt and audience: two builds at once
-- could store the older list last. The queued job waits for the one that is claimed.
CREATE FUNCTION claim_evidence_pack_sign_job(p_limit integer, p_lease_seconds integer)
RETURNS TABLE (job_id uuid, claim_token uuid, lease_until timestamptz, claims integer, org_id uuid,
               receipt_kind text, receipt_id uuid, audience text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  j public.evidence_pack_sign_jobs%ROWTYPE;
  now_ timestamptz := pg_catalog.clock_timestamp();
  lease timestamptz;
  token uuid;
  lapsed integer;
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100
     OR p_lease_seconds IS NULL OR p_lease_seconds NOT BETWEEN 1 AND 600 THEN
    RAISE EXCEPTION 'claim_evidence_pack_sign_job: limit 1-100, lease 1-600 s' USING ERRCODE = 'check_violation';
  END IF;
  lease := now_ + pg_catalog.make_interval(secs => p_lease_seconds);
  FOR j IN
    SELECT * FROM public.evidence_pack_sign_jobs x
     WHERE (x.status = 'claimed' AND x.lease_until <= now_)
        OR (x.status = 'queued' AND x.run_after <= now_
            AND NOT EXISTS (SELECT 1 FROM public.evidence_pack_sign_jobs y
                             WHERE y.status = 'claimed' AND y.audience = x.audience
                               AND coalesce(y.action_id, y.verification_id) = coalesce(x.action_id, x.verification_id)))
     ORDER BY x.run_after, x.id
     LIMIT p_limit
     FOR UPDATE OF x SKIP LOCKED
  LOOP
    lapsed := CASE WHEN j.status = 'claimed' THEN 1 ELSE 0 END;
    -- an erased org's job, or one whose lease lapsed 10 times: ended, never handed out
    IF j.lapses + lapsed >= 10
       OR EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = j.org_id) THEN
      UPDATE public.evidence_pack_sign_jobs x
         SET status = 'cancelled', lease_until = NULL, claim_token = NULL, lapses = j.lapses + lapsed
       WHERE x.id = j.id;
      CONTINUE;
    END IF;
    token := pg_catalog.gen_random_uuid();
    BEGIN
      UPDATE public.evidence_pack_sign_jobs x
         SET status = 'claimed', lease_until = lease, claim_token = token, claims = j.claims + 1,
             lapses = j.lapses + lapsed
       WHERE x.id = j.id;
    EXCEPTION WHEN unique_violation THEN
      CONTINUE; -- another worker claimed this receipt and audience since the read above
    END;
    job_id := j.id; claim_token := token; lease_until := lease; claims := j.claims + 1; org_id := j.org_id;
    receipt_kind := CASE WHEN j.action_id IS NULL THEN 'verification' ELSE 'action' END;
    receipt_id := coalesce(j.action_id, j.verification_id); audience := j.audience;
    RETURN NEXT;
  END LOOP;
END
$$;
--> statement-breakpoint
-- The claim holder puts the job back (no key, signing off). If a change queued another meanwhile, that one
-- covers it, and this one ends.
CREATE FUNCTION release_evidence_pack_sign_job(p_job uuid, p_claim uuid, p_retry_seconds integer)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  n integer;
BEGIN
  IF p_retry_seconds IS NULL OR p_retry_seconds NOT BETWEEN 1 AND 3600 THEN
    RAISE EXCEPTION 'release_evidence_pack_sign_job: retry 1-3600 s' USING ERRCODE = 'check_violation';
  END IF;
  BEGIN
    UPDATE public.evidence_pack_sign_jobs x
       SET status = 'queued', lease_until = NULL, claim_token = NULL,
           run_after = pg_catalog.clock_timestamp() + pg_catalog.make_interval(secs => p_retry_seconds)
     WHERE x.id = p_job AND x.status = 'claimed' AND x.claim_token = p_claim
       AND x.lease_until > pg_catalog.clock_timestamp();
    GET DIAGNOSTICS n = ROW_COUNT;
  EXCEPTION WHEN unique_violation THEN
    UPDATE public.evidence_pack_sign_jobs x SET status = 'cancelled', lease_until = NULL, claim_token = NULL
     WHERE x.id = p_job AND x.status = 'claimed' AND x.claim_token = p_claim;
    GET DIAGNOSTICS n = ROW_COUNT;
  END;
  RETURN n = 1;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION evidence_pack_signable(uuid, uuid), queue_evidence_packs(uuid, uuid, uuid, boolean), evidence_pack_changed(),
  request_evidence_pack(text, uuid), evidence_pack_pending(text, uuid, text), claim_evidence_pack_sign_job(integer, integer),
  release_evidence_pack_sign_job(uuid, uuid, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION request_evidence_pack(text, uuid), evidence_pack_pending(text, uuid, text) TO levyrail_app;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION claim_evidence_pack_sign_job(integer, integer),
  release_evidence_pack_sign_job(uuid, uuid, integer) TO levyrail_worker;
