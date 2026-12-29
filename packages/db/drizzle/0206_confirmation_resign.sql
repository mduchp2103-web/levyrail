-- ADR-034 §3.3, ADR-018a §2.7: confirmations are signed again after a revocation (audit A14-1), by the
-- rules of queue_receipt_resign (0118). It queues one sign job for each confirmation or withdrawal that has
-- signatures, all of them by revoked keys, in an org that is not erased; never one that was not signed yet
-- (its first job stands). It skips one with an open job, and one whose job created after the revocation has
-- ended: that one ended without a signature, and queueing it again would repeat it. So repeated calls
-- converge, each in its own transaction, after the revocation has committed: the writer reads the key row FOR
-- SHARE, so the set can no longer grow, and only READ COMMITTED sees all of it.
-- SECURITY INVOKER on purpose: the guard of confirmation_sign_jobs refuses any writer but its owner.
CREATE FUNCTION queue_confirmation_resign(p_limit integer DEFAULT 500) RETURNS integer
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  n integer;
BEGIN
  IF pg_catalog.current_setting('transaction_isolation') IS DISTINCT FROM 'read committed' THEN
    RAISE EXCEPTION 'queue_confirmation_resign: call it in a READ COMMITTED transaction'
      USING ERRCODE = 'feature_not_supported';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 10000 THEN
    RAISE EXCEPTION 'queue_confirmation_resign: limit must be 1 to 10000'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  INSERT INTO public.confirmation_sign_jobs (id, org_id, confirmation_id, run_after)
    SELECT pg_catalog.gen_random_uuid(), c.org_id, c.confirmation_id, pg_catalog.clock_timestamp()
      FROM (SELECT s.confirmation_id, s.org_id, max(k.revoked_at) AS revoked_at
              FROM public.receipt_signing_keys k
              JOIN public.confirmation_signatures s ON s.kid = k.kid
             WHERE k.revoked_at IS NOT NULL
             GROUP BY s.confirmation_id, s.org_id) c
     WHERE NOT EXISTS (SELECT 1 FROM public.confirmation_signatures g
                         JOIN public.receipt_signing_keys gk ON gk.kid = g.kid
                        WHERE g.confirmation_id = c.confirmation_id AND gk.revoked_at IS NULL)
       AND NOT EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = c.org_id)
       AND NOT EXISTS (SELECT 1 FROM public.confirmation_sign_jobs q
                        WHERE q.confirmation_id = c.confirmation_id
                          AND (q.status IN ('queued', 'claimed') OR q.created_at >= c.revoked_at))
     ORDER BY c.confirmation_id
     LIMIT p_limit
    ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION queue_confirmation_resign(integer) FROM PUBLIC;
--> statement-breakpoint
-- 0175 and 0174 took any stored signature as signed, a revoked key's too: a job queued above could end on it.
-- Both now ask for one by a key that is not revoked; the rest is unchanged.
CREATE OR REPLACE FUNCTION end_confirmation_sign_job(p_job uuid, p_claim uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  j public.confirmation_sign_jobs%ROWTYPE;
  signed boolean;
BEGIN
  SELECT * INTO j FROM public.confirmation_sign_jobs WHERE id = p_job FOR UPDATE;
  IF NOT FOUND OR j.status <> 'claimed' OR j.claim_token IS DISTINCT FROM p_claim
     OR j.lease_until <= pg_catalog.clock_timestamp() THEN
    RETURN false;
  END IF;
  signed := EXISTS (SELECT 1 FROM public.confirmation_signatures s
                      JOIN public.receipt_signing_keys k ON k.kid = s.kid
                     WHERE s.confirmation_id = j.confirmation_id AND k.revoked_at IS NULL);
  IF NOT EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = j.org_id)
     AND NOT signed THEN
    RAISE EXCEPTION 'job %: still signable, not ended', p_job USING ERRCODE = 'check_violation';
  END IF;
  -- signed already: the job ended signed (done); else it ends without a signature (cancelled)
  UPDATE public.confirmation_sign_jobs x
     SET status = CASE WHEN signed THEN 'done' ELSE 'cancelled' END,
         lease_until = NULL, claim_token = NULL
   WHERE x.id = j.id;
  RETURN true;
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION confirmation_sign_jobs_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
    RAISE EXCEPTION 'confirmation_sign_jobs: a job is never deleted' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NOT public.verification_writer_is_owner('public.confirmation_sign_jobs'::regclass) THEN
    RAISE EXCEPTION 'confirmation_sign_jobs: written by the database only'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'queued' OR NEW.claims <> 0 OR NEW.lapses <> 0 THEN
      RAISE EXCEPTION 'confirmation_sign_jobs: a new job is queued and unclaimed' USING ERRCODE = 'check_violation';
    END IF;
    NEW.created_at := pg_catalog.clock_timestamp();
    RETURN NEW;
  END IF;
  IF (NEW.id, NEW.org_id, NEW.confirmation_id, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.org_id, OLD.confirmation_id, OLD.created_at) THEN
    RAISE EXCEPTION 'confirmation_sign_jobs: a job keeps its confirmation' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.status IN ('done', 'cancelled') THEN
    RAISE EXCEPTION 'confirmation_sign_jobs: a finished job is final' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NOT (
       (NEW.status = 'claimed' AND NEW.claims = OLD.claims + 1
          -- a claim of a lapsed lease counts one lapse; a claim of a queued job none
          AND NEW.lapses = OLD.lapses + CASE WHEN OLD.status = 'claimed' THEN 1 ELSE 0 END
          AND (OLD.status = 'queued' OR (OLD.status = 'claimed' AND OLD.lease_until <= pg_catalog.clock_timestamp()))
          AND NEW.claim_token IS DISTINCT FROM OLD.claim_token AND NEW.lease_until > pg_catalog.clock_timestamp())
    OR (NEW.status IN ('queued', 'done', 'cancelled') AND OLD.status = 'claimed' AND NEW.claims = OLD.claims
        AND NEW.lapses = OLD.lapses + CASE WHEN NEW.status = 'cancelled' AND OLD.lease_until <= pg_catalog.clock_timestamp()
                                           THEN 1 ELSE 0 END)
    OR (NEW.status = 'cancelled' AND OLD.status = 'queued' AND NEW.claims = OLD.claims AND NEW.lapses = OLD.lapses)) THEN
    RAISE EXCEPTION 'confirmation_sign_jobs: not a step of the claim cycle' USING ERRCODE = 'check_violation';
  END IF;
  -- done means signed, by a key that is not revoked: a job ends without a signature only as cancelled
  IF NEW.status = 'done' AND NOT EXISTS (SELECT 1 FROM public.confirmation_signatures s
                                           JOIN public.receipt_signing_keys k ON k.kid = s.kid
                                          WHERE s.confirmation_id = NEW.confirmation_id AND k.revoked_at IS NULL) THEN
    RAISE EXCEPTION 'confirmation_sign_jobs: a job is done only once its confirmation is signed'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
