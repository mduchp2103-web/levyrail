-- Pins the per-action reads of the receipt builder (C4 7792633356 item 2, agreed in 7793461772).
-- receipt-reads.pg.test.ts measures what one receipt read fetches and expects it not to grow with
-- other actions or sites. Two of the builder's reads could change plan once the statistics changed
-- (after autovacuum's ANALYZE), and fetch more rows:
--   1. The site lookup (0116) filtered on `s.id = a.site_id AND s.org_id = a.org_id`. The planner
--      could take cms_sites_org_id_base_url_key and fetch every site of the org, then filter by id.
--      Now only the primary key drives it: `s.id = a.site_id`. The org is a recheck on that one row,
--      and another org's site gives a NULL host, as before when the join found no row. The payload
--      is unchanged, byte for byte (a signed receipt is compared to it, 0117).
--   2. receipt_unsigned_reason (0119) read the action's latest seq as max(seq). Without statistics
--      that was an aggregate over every event of the action; now it is `ORDER BY seq DESC LIMIT 1`
--      on the (action_id, seq) index, read backward, which fetches one event under any statistics.
--   3. The action's latest verification event (`axis = 'verification' ORDER BY seq DESC LIMIT 1`)
--      could become a bitmap scan of every event of the action. The partial index below holds only
--      verification events, which makes the one-event read the cheapest path. The planner may still
--      walk (action_id, seq) backward to the first verification event; either way the read stays
--      within this action's own events.
-- The function bodies are 0116's and 0119's, except for the lines marked 0129. Their comments in
-- 0116 and 0119 hold.
-- Not CONCURRENTLY (the migration is one transaction): it holds a SHARE lock on action_events
-- while it is built, which is short at this table's size.
CREATE INDEX "action_events_verification_by_action" ON "action_events" USING btree ("action_id","seq") WHERE "action_events"."axis" = 'verification';--> statement-breakpoint
CREATE OR REPLACE FUNCTION receipt_payload_core(p_action uuid) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT jsonb_build_object(
    'schema', 'levyrail.signed_receipt.v1',
    'action_id', a.id::text,
    'type', a.type,
    'snapshot', jsonb_build_object('hash', a.snapshot_hash),
    'execution', jsonb_build_object(
      'status', a.execution_status,
      'closed_at', CASE WHEN a.execution_status = 'UNKNOWN' THEN NULL
                        ELSE public.receipt_time(a.closed_at) END),
    'verification', jsonb_build_object(
      'status', a.verification_status,
      'evidence_level', a.evidence_level,
      'checks', coalesce((
        SELECT jsonb_agg(jsonb_build_object('check', c.chk, 'result', c.res, 'checked_at', c.at)
                         ORDER BY c.at COLLATE "C", c.chk COLLATE "C", c.res COLLATE "C")
          FROM (SELECT v.check AS chk, v.result AS res, public.receipt_time(v.checked_at) AS at
                  FROM public.verification_results v
                 WHERE v.org_id = a.org_id AND v.action_id = a.id
                   AND v.id::text IN (
                     -- The latest verification event first, then its cited ids (a LIMIT on the
                     -- expanded ids would keep only the first one).
                     SELECT jsonb_array_elements_text(
                              CASE WHEN jsonb_typeof(l.results) = 'array'
                                   THEN l.results ELSE '[]'::jsonb END)
                       FROM (SELECT e.data -> 'results' AS results
                               FROM public.action_events e
                              WHERE e.action_id = a.id AND e.axis = 'verification'
                              ORDER BY e.seq DESC
                              LIMIT 1) l)) c),
        '[]'::jsonb)))
    || CASE WHEN h.host IS NULL THEN '{}'::jsonb
            ELSE jsonb_build_object('target', jsonb_build_object('host', h.host)) END
    FROM public.actions a
    LEFT JOIN LATERAL (
      -- 0129: only the primary key drives this lookup; the org is a recheck on the one row.
      SELECT CASE WHEN s.org_id = a.org_id THEN public.receipt_link_host(s.base_url) END AS host
        FROM public.cms_sites s
       WHERE s.id = a.site_id) h ON true
   WHERE a.id = p_action
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION receipt_payload_core(uuid) FROM PUBLIC;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION receipt_unsigned_reason(p_action uuid, p_issuer text) RETURNS text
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
    -- 0129: the latest event by the (action_id, seq) index, read backward; max(seq) could become a
    -- read of every event of the action, depending on the statistics.
    cur_seq := coalesce((SELECT e.seq FROM public.action_events e WHERE e.action_id = a.id
                          ORDER BY e.seq DESC LIMIT 1), 0);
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
