CREATE TABLE "verification_publications" (
	"id" uuid PRIMARY KEY NOT NULL,
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "verification_publications_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"org_id" uuid NOT NULL,
	"verification_id" uuid NOT NULL,
	"public" boolean NOT NULL,
	"public_id" text,
	"actor_user_id" uuid NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "verification_publications_seq_unique" UNIQUE("seq"),
	CONSTRAINT "verification_publications_public_id_unique" UNIQUE("public_id"),
	CONSTRAINT "verification_publications_public_id" CHECK (CASE WHEN "verification_publications"."public" THEN "verification_publications"."public_id" IS NOT NULL AND "verification_publications"."public_id" ~ '^[A-Za-z0-9_-]{21}[AQgw]$' ELSE "verification_publications"."public_id" IS NULL END)
);
--> statement-breakpoint
ALTER TABLE "verification_events" DROP CONSTRAINT "verification_events_type_known";--> statement-breakpoint
ALTER TABLE "verification_publications" ADD CONSTRAINT "verification_publications_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verification_publications" ADD CONSTRAINT "verification_publications_verification_id_verifications_id_fk" FOREIGN KEY ("verification_id") REFERENCES "public"."verifications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verification_publications" ADD CONSTRAINT "verification_publications_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "verification_publications_verification_idx" ON "verification_publications" USING btree ("verification_id","seq");--> statement-breakpoint
ALTER TABLE "verification_events" ADD CONSTRAINT "verification_events_type_known" CHECK ("verification_events"."type" IN ('verify_only.created', 'verify_only.completed', 'verify_only.rechecked', 'verify_only.published', 'verify_only.unpublished'));--> statement-breakpoint
-- Hand-written from here (ADR-032 §3.6a, issue #2348): publishing a verification, the twin of
-- receipt_publications (0097). A new, empty table; the CHECK of verification_events above gains
-- the two ledger-only types verify_only.published and verify_only.unpublished (never sent as
-- outbound webhooks, §3.5).
-- * Tenants read their rows; the only write is set_verification_publication, as a user of the org
--   of the session (hard rule 2), with its verification_events row in the same transaction (hard
--   rule 3). Append-only: the latest row of a verification (by seq) is its state.
-- * The rows hold ids and times only, so the erasure of an account keeps them, as it keeps
--   receipt_publications; an erased org's verifications are never public (verification_publishable).
REVOKE ALL ON verification_publications FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON verification_publications TO levyrail_app;
--> statement-breakpoint
ALTER TABLE "verification_publications" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY verification_publications_read ON "verification_publications" FOR SELECT TO levyrail_app
  USING (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER verification_publications_append_only BEFORE UPDATE OR DELETE ON "verification_publications"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER verification_publications_no_truncate BEFORE TRUNCATE ON "verification_publications"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
-- verification_publishable: may this verification be public now? §3.6a "Eligible", read at the
-- publication and again at every public read:
--   1. it is done and its verdict is VERIFIED (never MISMATCH, NOT_FOUND, PENDING, UNVERIFIABLE);
--   2. it is not a re-check (rechecks_of is null, ADR-034);
--   3. it is signed: a verification_signatures row of it, of its org, whose kid is not revoked
--      (ADR-018 §5; a pending signature is "no");
--   4. the org's content is not erased (ADR-010).
-- No sandbox gate: a sandbox key cannot make a verification (0151's guard, §3.2).
-- A NULL anywhere is "no". Internal: it reads across tenants, so no runtime role may call it.
CREATE FUNCTION verification_publishable(p_verification uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT coalesce((
    SELECT v.state = 'done' AND v.verdict = 'VERIFIED' AND v.rechecks_of IS NULL
       AND NOT EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = v.org_id)
       AND EXISTS (SELECT 1 FROM public.verification_signatures s
                     JOIN public.receipt_signing_keys k ON k.kid = s.kid
                    WHERE s.verification_id = v.id AND s.org_id = v.org_id AND k.revoked_at IS NULL)
      FROM public.verifications v WHERE v.id = p_verification), false);
$$;
--> statement-breakpoint
-- Every insert, whoever makes it: the verification and the actor are of exactly org_id, the time
-- is the database clock, and a public row needs an eligible verification.
CREATE FUNCTION stamp_verification_publication() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF (SELECT v.org_id FROM public.verifications v WHERE v.id = NEW.verification_id) IS DISTINCT FROM NEW.org_id THEN
    PERFORM public.reject_cross_org('verification_id');
  END IF;
  IF (SELECT u.org_id FROM public.users u WHERE u.id = NEW.actor_user_id) IS DISTINCT FROM NEW.org_id THEN
    PERFORM public.reject_cross_org('actor_user_id');
  END IF;
  NEW.occurred_at := clock_timestamp();
  IF NEW.public AND NOT public.verification_publishable(NEW.verification_id) THEN
    RAISE EXCEPTION 'not_publishable: the verification is not eligible for a public page'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER verification_publications_stamp BEFORE INSERT ON "verification_publications"
  FOR EACH ROW EXECUTE FUNCTION stamp_verification_publication();
--> statement-breakpoint
-- set_verification_publication: publish (p_public true) or withdraw (false) the public page of a
-- verification of the session's org, as a user of exactly that org. The org is never an argument
-- (hard rule 2). The route mints p_public_id (16 random bytes, base64url); it is used only when a
-- row is written for p_public true. The verification row is locked, so two calls for one
-- verification are serial. The answer follows api-spec §6.6's table (no sandbox row, §3.6a):
--   * true, not public now  → a row with p_public_id (a new id after a withdrawal: an old id
--                             never comes back);
--   * true, already public and still eligible → nothing written, the standing row is returned;
--   * true, not eligible    → not_publishable, nothing written (a published one that became
--                             ineligible too);
--   * false, public now     → a withdrawal row;
--   * false, not public     → nothing written.
-- Each row written has its verify_only.published / verify_only.unpublished event (data: public
-- and public_id only), in this transaction. Returns the state that stands and the time of the row
-- it rests on (the latest row of the verification); with no row at all, the database clock.
-- Errors by prefix: verification_not_found (unknown, or another org's: one answer),
-- not_publishable, public_id_invalid.
CREATE FUNCTION set_verification_publication(p_verification uuid, p_actor_user uuid, p_public boolean, p_public_id text)
RETURNS TABLE (is_public boolean, public_id text, occurred_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o uuid := public.app_current_org_id();
  last public.verification_publications%ROWTYPE;
  has_last boolean;
  r public.verification_publications%ROWTYPE;
BEGIN
  IF o IS NULL OR p_actor_user IS NULL
     OR NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = p_actor_user AND u.org_id = o) THEN
    RAISE EXCEPTION 'verification publication: the actor is not a user of the organization of this session'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_public IS NULL THEN
    RAISE EXCEPTION 'verification publication: public is true or false'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM 1 FROM public.verifications v
    WHERE v.id = p_verification AND v.org_id = o FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'verification_not_found: no such verification' USING ERRCODE = 'check_violation';
  END IF;
  SELECT p.* INTO last FROM public.verification_publications p
    WHERE p.verification_id = p_verification AND p.org_id = o ORDER BY p.seq DESC LIMIT 1;
  has_last := FOUND;
  IF p_public THEN
    IF NOT public.verification_publishable(p_verification) THEN
      RAISE EXCEPTION 'not_publishable: the verification is not eligible for a public page'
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
  ELSIF NOT (has_last AND last.public) THEN
    RETURN QUERY SELECT false, NULL::text,
      CASE WHEN has_last THEN last.occurred_at ELSE clock_timestamp() END;
    RETURN;
  END IF;
  INSERT INTO public.verification_publications AS p (id, org_id, verification_id, public, public_id, actor_user_id)
    VALUES (gen_random_uuid(), o, p_verification, p_public,
            CASE WHEN p_public THEN p_public_id END, p_actor_user)
    RETURNING p.* INTO r;
  INSERT INTO public.verification_events (id, org_id, verification_id, type, data, occurred_at)
    VALUES (gen_random_uuid(), o, p_verification,
            CASE WHEN r.public THEN 'verify_only.published' ELSE 'verify_only.unpublished' END,
            jsonb_build_object('public', r.public, 'public_id', r.public_id), r.occurred_at);
  RETURN QUERY SELECT r.public, r.public_id, r.occurred_at;
END
$$;
--> statement-breakpoint
-- public_verification: the read of GET /public/verifications/{public_id}, with no org in the
-- session. One row only when this id is the latest row of its verification, that row is public,
-- and the verification is eligible now; unknown, malformed, withdrawn, replaced, ineligible,
-- erased: no row, one answer. The row is §3.6a's allowlist and nothing else, copied, never the
-- private record trimmed: type, provider, verdict and tier from the verification; since, checks
-- (check, result, checked_at) and object_sha256 as signed, from the payload of the JWS it serves
-- (the newest signature under a key that is not revoked); kid and that JWS; published_at, the
-- time of the publication row.
CREATE FUNCTION public_verification(p_public_id text)
RETURNS TABLE (verification_id uuid, type text, provider text, verdict text, since text, checks jsonb,
               tier text, object_sha256 text, kid text, jws text, published_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT v.id, v.type, v.provider, v.verdict, s.doc->>'since',
         (SELECT coalesce(jsonb_agg(jsonb_build_object('check', c->'check', 'result', c->'result',
                                                       'checked_at', c->'checked_at') ORDER BY i), '[]'::jsonb)
            FROM jsonb_array_elements(s.doc->'checks') WITH ORDINALITY AS x(c, i)),
         v.tier, s.doc->>'object_sha256', s.kid,
         public.anchor_verification_jws(s.kid, s.payload, s.signature), p.occurred_at
    FROM public.verification_publications p
    JOIN public.verifications v ON v.id = p.verification_id AND v.org_id = p.org_id
    CROSS JOIN LATERAL (
      SELECT g.kid, g.payload, g.signature, convert_from(g.payload, 'UTF8')::jsonb AS doc
        FROM public.verification_signatures g
        JOIN public.receipt_signing_keys k ON k.kid = g.kid
       WHERE g.verification_id = v.id AND g.org_id = v.org_id AND k.revoked_at IS NULL
       ORDER BY g.signed_at DESC, g.kid DESC LIMIT 1) s
   WHERE p.public_id = p_public_id AND p.public
     AND p.seq = (SELECT max(q.seq) FROM public.verification_publications q
                   WHERE q.verification_id = p.verification_id)
     AND public.verification_publishable(p.verification_id);
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION verification_publishable(uuid), stamp_verification_publication(),
  set_verification_publication(uuid, uuid, boolean, text), public_verification(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION set_verification_publication(uuid, uuid, boolean, text),
  public_verification(text) TO levyrail_app;
