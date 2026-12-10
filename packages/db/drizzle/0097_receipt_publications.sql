CREATE TABLE "receipt_publications" (
	"id" uuid PRIMARY KEY NOT NULL,
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "receipt_publications_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"org_id" uuid NOT NULL,
	"action_id" uuid NOT NULL,
	"public" boolean NOT NULL,
	"public_id" text,
	"actor_user_id" uuid NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "receipt_publications_seq_unique" UNIQUE("seq"),
	CONSTRAINT "receipt_publications_public_id_unique" UNIQUE("public_id"),
	CONSTRAINT "receipt_publications_public_id" CHECK (CASE WHEN "receipt_publications"."public" THEN "receipt_publications"."public_id" IS NOT NULL AND "receipt_publications"."public_id" ~ '^[A-Za-z0-9_-]{21}[AQgw]$' ELSE "receipt_publications"."public_id" IS NULL END)
);
--> statement-breakpoint
ALTER TABLE "receipt_publications" ADD CONSTRAINT "receipt_publications_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipt_publications" ADD CONSTRAINT "receipt_publications_action_id_actions_id_fk" FOREIGN KEY ("action_id") REFERENCES "public"."actions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipt_publications" ADD CONSTRAINT "receipt_publications_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "receipt_publications_action_idx" ON "receipt_publications" USING btree ("action_id","seq");
--> statement-breakpoint
-- Hand-written from here (ADR-005 §2.11 with its clarification of 10/12, api-spec §6.6, issue
-- #191 item 11). A new, empty table: no lock on any existing one.
-- * Tenants read their rows; the only write is set_receipt_publication, as a user of the org of
--   the session (hard rule 2). Append-only (hard rule 3): the latest row of an action is its
--   state.
-- * The rows hold ids and times only, so the erasure of an account keeps them; an erased org's
--   receipts are never public (receipt_publishable).
REVOKE ALL ON receipt_publications FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON receipt_publications TO levyrail_app;
--> statement-breakpoint
ALTER TABLE "receipt_publications" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY receipt_publications_read ON "receipt_publications" FOR SELECT TO levyrail_app
  USING (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER receipt_publications_append_only BEFORE UPDATE OR DELETE ON "receipt_publications"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER receipt_publications_no_truncate BEFORE TRUNCATE ON "receipt_publications"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
-- receipt_publishable: may this action's receipt be public now? The gates of ADR-005 §2.11,
-- read at the selection and again at every public read:
--   1. execution SUCCEEDED, verification VERIFIED, evidence_level 'verified', not a sandbox
--      action (ADR-014 §2.6), and the org's content not erased (ADR-010);
--   2. the action's latest verification event is VERIFIED, and every verification_results row it
--      cites (data.results) is of this action and org and is 'pass';
--   3. every cited row that has an address_class has 'public', and at least one such row exists
--      (rest_readback and connector_read rows have none: an action verified only by those is not
--      publishable); a dev_allowed row is never public;
--   4. a cms_post also has a passing rest_readback and a passing public_url among them
--      (docs/lev-002/api-spec.md §4.3 point 3).
-- A NULL anywhere is "no". Internal: it reads across tenants, so no runtime role may call it.
CREATE FUNCTION receipt_publishable(p_action uuid) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  a record;
  ev record;
  ids uuid[];
  n integer;
  passed integer;
  open_class integer;
  other_class integer;
  readback boolean;
  page boolean;
BEGIN
  SELECT x.id, x.org_id, x.target_kind INTO a
    FROM public.actions x
    WHERE x.id = p_action
      AND x.execution_status = 'SUCCEEDED' AND x.verification_status = 'VERIFIED'
      AND x.evidence_level = 'verified' AND x.sandbox IS FALSE
      AND NOT EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = x.org_id);
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT e.to_status, e.data INTO ev
    FROM public.action_events e
    WHERE e.action_id = a.id AND e.org_id = a.org_id AND e.axis = 'verification'
    ORDER BY e.seq DESC LIMIT 1;
  IF NOT FOUND OR ev.to_status IS DISTINCT FROM 'VERIFIED'
     OR jsonb_typeof(ev.data->'results') IS DISTINCT FROM 'array' THEN
    RETURN false;
  END IF;
  -- The event trigger (0034) only lets uuids in; a value that is not one is "no", never an error
  -- on the public read.
  IF EXISTS (SELECT 1 FROM jsonb_array_elements_text(ev.data->'results') v
             WHERE v !~ '^[0-9a-fA-F]{8}-([0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$') THEN
    RETURN false;
  END IF;
  SELECT coalesce(array_agg(DISTINCT v::uuid), '{}') INTO ids
    FROM jsonb_array_elements_text(ev.data->'results') v;
  SELECT count(*), count(*) FILTER (WHERE r.result = 'pass'),
         count(*) FILTER (WHERE r.address_class = 'public'),
         count(*) FILTER (WHERE r.address_class IS NOT NULL AND r.address_class <> 'public'),
         coalesce(bool_or(r.check = 'rest_readback' AND r.result = 'pass'), false),
         coalesce(bool_or(r.check = 'public_url' AND r.result = 'pass'), false)
    INTO n, passed, open_class, other_class, readback, page
    FROM public.verification_results r
    WHERE r.id = ANY (ids) AND r.action_id = a.id AND r.org_id = a.org_id;
  RETURN coalesce(n > 0 AND n = cardinality(ids) AND passed = n
    AND open_class >= 1 AND other_class = 0
    AND (a.target_kind <> 'cms_post' OR (readback AND page)), false);
END
$$;
--> statement-breakpoint
-- Every insert, whoever makes it: the action and the actor are of exactly org_id, the time is the
-- database clock, and a public row needs an eligible action.
CREATE FUNCTION stamp_receipt_publication() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF (SELECT x.org_id FROM public.actions x WHERE x.id = NEW.action_id) IS DISTINCT FROM NEW.org_id THEN
    PERFORM public.reject_cross_org('action_id');
  END IF;
  IF (SELECT u.org_id FROM public.users u WHERE u.id = NEW.actor_user_id) IS DISTINCT FROM NEW.org_id THEN
    PERFORM public.reject_cross_org('actor_user_id');
  END IF;
  NEW.occurred_at := clock_timestamp();
  IF NEW.public AND (SELECT x.sandbox FROM public.actions x WHERE x.id = NEW.action_id) THEN
    RAISE EXCEPTION 'sandbox_receipt_not_public: a sandbox action has no public receipt'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.public AND NOT public.receipt_publishable(NEW.action_id) THEN
    RAISE EXCEPTION 'not_publishable: the action is not eligible for a public receipt'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER receipt_publications_stamp BEFORE INSERT ON "receipt_publications"
  FOR EACH ROW EXECUTE FUNCTION stamp_receipt_publication();
--> statement-breakpoint
-- set_receipt_publication: select (p_public true) or withdraw (false) the public receipt of an
-- action of the session's org, as a user of exactly that org. The org is never an argument (hard
-- rule 2). The route mints p_public_id (16 random bytes, base64url); it is used only when a row
-- is written for p_public true. The action row is locked, so two calls for one action are serial.
--   * true, not public now  → a row with p_public_id (a new id after a withdrawal: an old id
--                             never comes back);
--   * true, already public and still eligible → nothing written, the standing row is returned
--                             (a double click does not rotate the link);
--   * false, public now     → a withdrawal row;
--   * false, not public     → nothing written.
-- Returns the state that stands and the time of the row it rests on (the latest row of the
-- action); for an action with no row at all, the database clock of the call.
-- Errors by prefix: action_not_found (unknown, or another org's: one answer),
-- sandbox_receipt_not_public (nothing written), not_publishable, public_id_invalid.
CREATE FUNCTION set_receipt_publication(p_action uuid, p_actor_user uuid, p_public boolean, p_public_id text)
RETURNS TABLE (is_public boolean, public_id text, occurred_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o uuid := public.app_current_org_id();
  box boolean;
  last public.receipt_publications%ROWTYPE;
  has_last boolean;
BEGIN
  IF o IS NULL OR p_actor_user IS NULL
     OR NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = p_actor_user AND u.org_id = o) THEN
    RAISE EXCEPTION 'receipt publication: the actor is not a user of the organization of this session'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_public IS NULL THEN
    RAISE EXCEPTION 'receipt publication: public is true or false'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT x.sandbox INTO box FROM public.actions x
    WHERE x.id = p_action AND x.org_id = o FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'action_not_found: no such action' USING ERRCODE = 'check_violation';
  END IF;
  SELECT p.* INTO last FROM public.receipt_publications p
    WHERE p.action_id = p_action AND p.org_id = o ORDER BY p.seq DESC LIMIT 1;
  has_last := FOUND;
  IF p_public THEN
    IF box THEN
      RAISE EXCEPTION 'sandbox_receipt_not_public: a sandbox action has no public receipt'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NOT public.receipt_publishable(p_action) THEN
      RAISE EXCEPTION 'not_publishable: the action is not eligible for a public receipt'
        USING ERRCODE = 'check_violation';
    END IF;
    IF has_last AND last.public THEN
      RETURN QUERY SELECT true, last.public_id, last.occurred_at;
      RETURN;
    END IF;
    IF p_public_id IS NULL OR p_public_id !~ '^[A-Za-z0-9_-]{21}[AQgw]$' THEN
      RAISE EXCEPTION 'public_id_invalid: 16 random bytes in base64url are required'
        USING ERRCODE = 'invalid_parameter_value';
    END IF;
    RETURN QUERY
      INSERT INTO public.receipt_publications AS p (id, org_id, action_id, public, public_id, actor_user_id)
      VALUES (gen_random_uuid(), o, p_action, true, p_public_id, p_actor_user)
      RETURNING p.public, p.public_id, p.occurred_at;
    RETURN;
  END IF;
  IF has_last AND last.public THEN
    RETURN QUERY
      INSERT INTO public.receipt_publications AS p (id, org_id, action_id, public, public_id, actor_user_id)
      VALUES (gen_random_uuid(), o, p_action, false, NULL, p_actor_user)
      RETURNING p.public, p.public_id, p.occurred_at;
    RETURN;
  END IF;
  RETURN QUERY SELECT false, NULL::text,
    CASE WHEN has_last THEN last.occurred_at ELSE clock_timestamp() END;
END
$$;
--> statement-breakpoint
-- public_receipt_action: the pre-tenant lookup of GET /public/receipts/{public_id}. A row only
-- when this id is the latest row of its action, that row is public, and the gates hold now.
-- Unknown, malformed, withdrawn, replaced, ineligible, sandbox, erased: no row, one answer.
CREATE FUNCTION public_receipt_action(p_public_id text)
RETURNS TABLE (org_id uuid, action_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT p.org_id, p.action_id
    FROM public.receipt_publications p
   WHERE p.public_id = p_public_id AND p.public
     AND p.seq = (SELECT max(q.seq) FROM public.receipt_publications q WHERE q.action_id = p.action_id)
     AND public.receipt_publishable(p.action_id);
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION receipt_publishable(uuid), stamp_receipt_publication(),
  set_receipt_publication(uuid, uuid, boolean, text), public_receipt_action(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION set_receipt_publication(uuid, uuid, boolean, text),
  public_receipt_action(text) TO levyrail_app;
