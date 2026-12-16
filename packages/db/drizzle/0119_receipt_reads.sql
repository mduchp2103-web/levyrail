-- ADR-018a PR 2b-iv (§2.4 "Reads"; ADR-018 §2 `unsigned_reason`, amended #1388; interface agreed
-- with C2 on #278, 7739598153): why the action's CURRENT content is not signed, or NULL when it is.
-- Both receipts call it inside the org's own REPEATABLE READ snapshot (withOrgSnapshot: the private
-- one under the session's org, the public one after public_receipt_action), in the same read as the
-- signature list and the receipt body, so all three see one state; with the issuer the API is
-- configured with (LEVYRAIL_RECEIPT_ISSUER); the API serves `signatures[]` and this reason together
-- or not at all. Every case is computed from stored rows with the writer's own rules (0117), so the
-- reason can never disagree with what the writer would do:
--   NULL                    the builder's content now equals the newest stored payload's content
--                           (without iss and receipt_version), never decided by the basis;
--   sandbox                 a sandbox action (never signed in v1);
--   held_for_review         drift (content differs from the newest signature's while the basis is
--                           not newer: 0117 refuses it as LRR05), or the payload of the next version
--                           with this issuer would be over 16 KiB, or the payload cannot be built
--                           (a time with no payload form, which the writer refuses too);
--   before_signing_started  no signature, no receipt_sign/receipt_resign job queued or claimed
--                           (a pending job is signed once a key is usable, ADR-018a §2.5), and the
--                           action's last recorded change is before the first activated_at of this
--                           issuer's keys (or the issuer has no key);
--   not_signed_yet          everything else (a job is pending, or signing is off).
-- Not returned here: test_network (ADR-018 §7, contract `planned`). It comes with the x402
-- test-network PR, which knows a test-network payment; until then this function never says it.
-- An erased org's action is refused (LRR02 receipt_org_erased, as the writer refuses it), never
-- answered with one of the reasons: none of them applies. The public lookup already excludes it
-- (0097); the private receipt of an erased org (served with erased_at and no content) carries
-- neither signatures nor unsigned_reason, and the API does not call this for it (ADR-018a §2.4).
-- An action the session cannot see is refused (no_data_found), never answered with a reason.
-- Cost, on the public route under its per-IP limit: one action. Every read is by this action's id
-- (actions, receipt_signatures, action_events, execution_reports, jobs, and the builder
-- receipt_payload_core) or by this org's id (org_content_erasures) or by the issuer
-- (receipt_signing_keys); nothing scans other actions.
-- Whether one action has a signing job pending, by its id: no other index covers a claimed signing
-- job by action, so without this the lookup below walks every open job (C4 condition 2, #1443).
-- Not CONCURRENTLY (the migration is one transaction): it holds a SHARE lock on jobs while it is
-- built, which is short at this table's size; the index holds only open signing jobs.
CREATE INDEX "jobs_receipt_open_by_action" ON "jobs" USING btree ("action_id") WHERE "jobs"."status" IN ('queued', 'claimed') AND "jobs"."kind" IN ('receipt_sign', 'receipt_resign');--> statement-breakpoint
CREATE FUNCTION receipt_unsigned_reason(p_action uuid, p_issuer text) RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  a record;
  content jsonb;
  latest integer;
  latest_payload bytea;
  latest_seq integer;
  latest_reports integer;
  cur_seq integer;
  cur_reports integer;
  first_active timestamptz;
  last_change timestamptz;
BEGIN
  IF p_issuer IS NULL THEN
    RAISE EXCEPTION 'receipt_unsigned_reason: no issuer' USING ERRCODE = 'null_value_not_allowed';
  END IF;
  SELECT x.id, x.org_id, x.sandbox, x.execution_status INTO a
    FROM public.actions x WHERE x.id = p_action AND public.app_org_visible(x.org_id);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'receipt_unsigned_reason: no such action' USING ERRCODE = 'no_data_found';
  END IF;
  IF EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = a.org_id) THEN
    RAISE EXCEPTION 'receipt_org_erased' USING ERRCODE = 'LRR02';
  END IF;
  IF a.sandbox THEN
    RETURN 'sandbox';
  END IF;
  SELECT s.receipt_version, s.payload, s.basis_event_seq, s.basis_report_count
    INTO latest, latest_payload, latest_seq, latest_reports
    FROM public.receipt_signatures s WHERE s.action_id = a.id
   ORDER BY s.receipt_version DESC, s.signed_at DESC LIMIT 1;
  -- Only a closed execution has a payload form (receipt_time refuses an open one, 0116).
  IF a.execution_status IN ('SUCCEEDED', 'FAILED', 'UNKNOWN') THEN
    -- The builder refuses a time with no payload form (receipt_time, 0116: check_violation, e.g. a
    -- NULL or infinite closed_at or checked_at). Such content cannot be signed, and the writer's
    -- receipt_sign_input refuses it the same way, so the reason is held_for_review rather than an
    -- error that would fail the whole receipt read (C4 S1 on #1443). Only that refusal is caught.
    BEGIN
      content := public.receipt_payload_core(a.id);
    EXCEPTION WHEN check_violation THEN
      RETURN 'held_for_review';
    END;
    IF latest_payload IS NOT NULL
       AND content = pg_catalog.convert_from(latest_payload, 'UTF8')::jsonb - 'iss' - 'receipt_version' THEN
      RETURN NULL;
    END IF;
    IF pg_catalog.octet_length(public.receipt_jcs(content || pg_catalog.jsonb_build_object(
         'iss', p_issuer, 'receipt_version', coalesce(latest, 0) + 1))) > 16384 THEN
      RETURN 'held_for_review';
    END IF;
  END IF;
  IF latest IS NOT NULL THEN
    SELECT coalesce(max(e.seq), 0) INTO cur_seq FROM public.action_events e WHERE e.action_id = a.id;
    SELECT count(*) INTO cur_reports FROM public.execution_reports r WHERE r.action_id = a.id;
    IF (cur_seq, cur_reports) <= (latest_seq, latest_reports) THEN
      RETURN 'held_for_review';
    END IF;
    RETURN 'not_signed_yet';
  END IF;
  SELECT min(k.activated_at) INTO first_active FROM public.receipt_signing_keys k WHERE k.issuer = p_issuer;
  SELECT max(t) INTO last_change FROM (
    SELECT max(e.recorded_at) AS t FROM public.action_events e WHERE e.action_id = a.id
    UNION ALL
    SELECT max(r.reported_at) FROM public.execution_reports r WHERE r.action_id = a.id) c;
  IF (first_active IS NULL OR last_change < first_active)
     AND NOT EXISTS (SELECT 1 FROM public.jobs j
                      WHERE j.action_id = a.id AND j.kind IN ('receipt_sign', 'receipt_resign')
                        AND j.status IN ('queued', 'claimed')) THEN
    RETURN 'before_signing_started';
  END IF;
  RETURN 'not_signed_yet';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION receipt_unsigned_reason(uuid, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION receipt_unsigned_reason(uuid, text) TO levyrail_app;
