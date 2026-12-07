CREATE TABLE "erasure_gates" (
	"org_id" uuid PRIMARY KEY NOT NULL
);
--> statement-breakpoint
CREATE TABLE "erasure_holds" (
	"org_id" uuid PRIMARY KEY NOT NULL,
	"erased" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "erasure_requests" (
	"id" uuid PRIMARY KEY NOT NULL,
	"person_id" uuid NOT NULL,
	"org_ids" uuid[] NOT NULL,
	"email_sha256" text NOT NULL,
	"requested_by" text NOT NULL,
	"reason" text NOT NULL,
	"counts" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "erasure_requests_org_ids" CHECK (cardinality("erasure_requests"."org_ids") >= 1),
	CONSTRAINT "erasure_requests_email_sha256" CHECK ("erasure_requests"."email_sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "erasure_requests_requested_by" CHECK (kill_switch_note_ok("erasure_requests"."requested_by", 200)),
	CONSTRAINT "erasure_requests_reason" CHECK (kill_switch_note_ok("erasure_requests"."reason", 200)),
	CONSTRAINT "erasure_requests_counts" CHECK (jsonb_typeof("erasure_requests"."counts") = 'object')
);
--> statement-breakpoint
CREATE TABLE "org_content_erasures" (
	"org_id" uuid PRIMARY KEY NOT NULL,
	"erased_at" timestamp with time zone NOT NULL,
	"erasure_request_id" uuid NOT NULL
);
--> statement-breakpoint
ALTER TABLE "erasure_requests" ADD CONSTRAINT "erasure_requests_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_content_erasures" ADD CONSTRAINT "org_content_erasures_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_content_erasures" ADD CONSTRAINT "org_content_erasures_erasure_request_id_erasure_requests_id_fk" FOREIGN KEY ("erasure_request_id") REFERENCES "public"."erasure_requests"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
-- LEV-010 slice L1 (ADR-010 §2.1 and §2.8 point 1; docs/lev-010/spec-erasure.md §5): the marker
-- of an erased org, the operator's record of an erasure, and the erasure gate and hold.
-- * erasure_requests: written only by erase_account() (a later slice, the owner); no runtime role
--   has any grant, so no tenant reads it. org_content_erasures: one row per erased org; a tenant
--   reads its own row. Both are append-only, with no guarded bypass.
-- * erasure_gates / erasure_holds: the lock pattern of 0039 (ADR-008 §2.5), one pair of rows per
--   org, created with the org (a trigger on organizations; the orgs there are get theirs here),
--   not on first use: a row inserted by a transaction still open would make an erasure and a
--   new writer wait for that transaction instead of queueing at the gate, and whichever woke
--   first would go on. A pass or a lock that finds no row is refused. A writer of content calls erasure_pass(org) (from the write guard
--   of the next slice): the gate FOR UPDATE inside a subtransaction that is rolled back at once
--   (it only queued behind an erasure that holds or waits for the gate), then the hold row FOR
--   SHARE to commit, reading from that row whether the org is erased. erasure_lock(org) keeps the
--   gate to commit and takes the hold row FOR UPDATE: it waits only for writers already under
--   way, whose rows are then visible to the erasure's statements; every later writer waits for
--   the erasure to commit and then sees the marker.
-- * A transaction writes many content rows, so unlike a guarded insert (0039: one pass per
--   transaction) a pass may be repeated. Only the first pass of a transaction for an org goes to
--   the gate: a transaction that holds the hold row and came to the gate again would wait there
--   for an erasure that waits for it. The first pass leaves a mark (a shared advisory lock of the
--   transaction, keyed by its own id and the org, as in 0039); a marked pass skips the gate and
--   takes the hold row FOR SHARE again. The mark is NOT trusted for more than that: a session
--   that sets the mark itself, without a pass, still waits at the hold row for a running erasure
--   and then reads the marker. It only gives up its place in the queue behind a waiting erasure.
-- * Lock order with the kill switch (agreed on issue #278, 7/12, C2 and C4): erasure rows first,
--   kill-switch rows after. Dispatch inserts an action event (content, an erasure pass) before
--   its guarded attempt insert (a kill-switch pass). erase_account() therefore does not lock the
--   account itself: it takes erasure_lock() first, then the kill-switch hold row FOR SHARE, and
--   only then reads whether the account is locked.
-- * No GRANT EXECUTE: erasure_pass() is called by SECURITY DEFINER triggers, erasure_lock() by
--   erase_account(); a pass or a lock of the runtime role's own making has no meaning.
REVOKE ALL ON "erasure_requests", "org_content_erasures", "erasure_gates", "erasure_holds" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON "org_content_erasures" TO levyrail_app;
--> statement-breakpoint
ALTER TABLE "erasure_requests" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "org_content_erasures" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "erasure_gates" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "erasure_holds" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY org_content_erasures_read ON "org_content_erasures" FOR SELECT TO levyrail_app
  USING (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER erasure_requests_append_only BEFORE UPDATE OR DELETE ON "erasure_requests"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER erasure_requests_no_truncate BEFORE TRUNCATE ON "erasure_requests"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER org_content_erasures_append_only BEFORE UPDATE OR DELETE ON "org_content_erasures"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER org_content_erasures_no_truncate BEFORE TRUNCATE ON "org_content_erasures"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER erasure_gates_append_only BEFORE UPDATE OR DELETE ON "erasure_gates"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER erasure_gates_no_truncate BEFORE TRUNCATE ON "erasure_gates"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
-- A hold row is never removed and changes once: `erased` goes from false to true, with the
-- org's marker row (the trigger below). That change is what makes the marker safe for a writer
-- under REPEATABLE READ or SERIALIZABLE: when it locks a hold row changed since its snapshot,
-- PostgreSQL ends it with a serialization failure, so it never goes on with a snapshot that
-- cannot show the marker.
CREATE FUNCTION guard_erasure_hold() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.org_id = OLD.org_id AND OLD.erased IS FALSE AND NEW.erased IS TRUE
     AND EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = NEW.org_id) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'erasure_holds is append-only: a row only goes from not erased to erased, with its marker row'
    USING ERRCODE = 'restrict_violation';
END
$$;
--> statement-breakpoint
CREATE TRIGGER erasure_holds_append_only BEFORE UPDATE OR DELETE ON "erasure_holds"
  FOR EACH ROW EXECUTE FUNCTION guard_erasure_hold();
--> statement-breakpoint
-- The marker and the flag of the hold row are written together. The UPDATE needs the hold row
-- exclusively, so even a marker inserted without erasure_lock() waits for the writers under way.
CREATE FUNCTION mark_erasure_hold() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  UPDATE public.erasure_holds h SET erased = true WHERE h.org_id = NEW.org_id AND NOT h.erased;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'erasure: the hold row of % is missing or already marked', NEW.org_id
      USING ERRCODE = 'internal_error';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER org_content_erasures_mark_hold AFTER INSERT ON "org_content_erasures"
  FOR EACH ROW EXECUTE FUNCTION mark_erasure_hold();
--> statement-breakpoint
CREATE TRIGGER erasure_holds_no_truncate BEFORE TRUNCATE ON "erasure_holds"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE FUNCTION create_erasure_lock_rows() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  INSERT INTO public.erasure_holds (org_id) VALUES (NEW.id) ON CONFLICT DO NOTHING;
  INSERT INTO public.erasure_gates (org_id) VALUES (NEW.id) ON CONFLICT DO NOTHING;
  RETURN NULL;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION create_erasure_lock_rows() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER organizations_erasure_lock_rows AFTER INSERT ON "organizations"
  FOR EACH ROW EXECUTE FUNCTION create_erasure_lock_rows();
--> statement-breakpoint
INSERT INTO "erasure_holds" ("org_id") SELECT o.id FROM "organizations" o;
--> statement-breakpoint
INSERT INTO "erasure_gates" ("org_id") SELECT o.id FROM "organizations" o;
--> statement-breakpoint
-- Internal: whether this transaction carries the mark of a pass for the org.
CREATE FUNCTION erasure_passed(p_org uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM pg_catalog.pg_locks l
    WHERE l.locktype = 'advisory' AND l.pid = pg_catalog.pg_backend_pid() AND l.granted
      AND l.objsubid = 2 AND l.classid::bigint = 1163018579
      AND l.objid::bigint = (pg_catalog.hashtext(
            pg_catalog.pg_current_xact_id()::text || ':' || p_org::text)::bigint & 4294967295));
$$;
--> statement-breakpoint
-- Internal: the pass of a writer of content for one org. Returns when the org was erased, or
-- NULL. Whether the org is erased is read from the hold row as it is locked: under READ
-- COMMITTED that is the row's latest version; under an older snapshot a row marked meanwhile
-- ends the statement with a serialization failure (the caller retries and then sees the marker).
CREATE FUNCTION erasure_pass(p_org uuid) RETURNS timestamptz
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  held boolean := false;
  gone boolean;
  at timestamptz;
BEGIN
  IF p_org IS NULL THEN
    RAISE EXCEPTION 'erasure: a write of content names its organization' USING ERRCODE = 'check_violation';
  END IF;
  IF public.erasure_passed(p_org) THEN
    -- A later pass of this transaction: no gate (see the header). The hold row again, so a mark
    -- without a pass behind it gains nothing.
    SELECT h.erased INTO gone FROM public.erasure_holds h WHERE h.org_id = p_org FOR SHARE;
    held := FOUND;
  END IF;
  IF NOT held THEN
    BEGIN
      PERFORM 1 FROM public.erasure_gates g WHERE g.org_id = p_org FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'erasure: the gate row of % is missing', p_org USING ERRCODE = 'internal_error';
      END IF;
      RAISE EXCEPTION 'release the gate' USING ERRCODE = 'LRW00';
    EXCEPTION WHEN SQLSTATE 'LRW00' THEN
      NULL;
    END;
    SELECT h.erased INTO gone FROM public.erasure_holds h WHERE h.org_id = p_org FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'erasure: the hold row of % is missing', p_org USING ERRCODE = 'internal_error';
    END IF;
    -- The mark. The result is not read: if the key is held exclusively by another session, the
    -- pass still stands; only the next one goes to the gate again.
    PERFORM pg_catalog.pg_try_advisory_xact_lock_shared(1163018579,
      pg_catalog.hashtext(pg_catalog.pg_current_xact_id()::text || ':' || p_org::text));
  END IF;
  IF NOT gone THEN
    RETURN NULL;
  END IF;
  SELECT e.erased_at INTO at FROM public.org_content_erasures e WHERE e.org_id = p_org;
  IF at IS NULL THEN
    RAISE EXCEPTION 'erasure: the hold row of % is marked and its marker row is missing', p_org
      USING ERRCODE = 'internal_error';
  END IF;
  RETURN at;
END
$$;
--> statement-breakpoint
-- Internal: the erasure's side. The gate, kept to commit: from here on no first pass of this
-- org gets through. Then the hold row: waits only for the writers that already hold it shared.
-- The wait is bounded by the caller's lock_timeout; when it gives up nothing was written.
CREATE FUNCTION erasure_lock(p_org uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF p_org IS NULL THEN
    RAISE EXCEPTION 'erasure: a lock names its organization' USING ERRCODE = 'check_violation';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'erasure: the lock is taken under READ COMMITTED only'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF public.erasure_passed(p_org) THEN
    -- Its shared hold against another erasure's gate would be a cycle.
    RAISE EXCEPTION 'erasure: not in a transaction that passed the gate of this org'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  PERFORM 1 FROM public.erasure_gates g WHERE g.org_id = p_org FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'erasure: the gate row of % is missing', p_org USING ERRCODE = 'internal_error';
  END IF;
  PERFORM 1 FROM public.erasure_holds h WHERE h.org_id = p_org FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'erasure: the hold row of % is missing', p_org USING ERRCODE = 'internal_error';
  END IF;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION erasure_passed(uuid), erasure_pass(uuid), erasure_lock(uuid),
  guard_erasure_hold(), mark_erasure_hold() FROM PUBLIC;
