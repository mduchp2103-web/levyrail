-- Connector bindings (issue #1570 part B; ADR-029 §2.3-2.4, ADR-030 §2.3-2.4): a Discord guild or
-- a Teams tenant bound to one org, with no secret (the verifier's credential is the deploy's own).
-- * connector_account_objects: the teams of a Teams account. Same-tenant key on (account_id, org_id,
--   provider, host); one live binding of a team across orgs; released (never deleted) when its
--   account is revoked, deleted only by an erasure. The tenant role reads its own rows, writes none.
-- * connect_connector_binding(): binds a guild or a tenant and its teams, as a user of exactly the
--   session's org. A guild or team bound by another org is answered with no row, as a refusal
--   with nothing to tell (C2 maps it to the generic oauth_failed); nothing is written.
--   No move here: that waits for the maintainer decisions D-d4 / D-t5 (the next migration).
-- * connector_secrets refuses a row of a Discord or Teams account.
CREATE TABLE "connector_account_objects" (
	"account_id" uuid NOT NULL,
	"org_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"host" text NOT NULL,
	"object_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"released_at" timestamp with time zone,
	CONSTRAINT "connector_account_objects_pk" PRIMARY KEY("account_id","object_id"),
	CONSTRAINT "connector_account_objects_provider" CHECK ("connector_account_objects"."provider" = 'teams'),
	CONSTRAINT "connector_account_objects_object" CHECK ("connector_account_objects"."object_id" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
	CONSTRAINT "connector_account_objects_released" CHECK ("connector_account_objects"."released_at" IS NULL OR "connector_account_objects"."released_at" >= "connector_account_objects"."created_at")
);
--> statement-breakpoint
ALTER TABLE "connector_accounts" ADD CONSTRAINT "connector_accounts_id_org_provider_host" UNIQUE("id","org_id","provider","host");--> statement-breakpoint
ALTER TABLE "connector_account_objects" ADD CONSTRAINT "connector_account_objects_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connector_account_objects" ADD CONSTRAINT "connector_account_objects_account_fk" FOREIGN KEY ("account_id","org_id","provider","host") REFERENCES "public"."connector_accounts"("id","org_id","provider","host") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "connector_account_objects_live_unique" ON "connector_account_objects" USING btree ("provider","host","object_id") WHERE "connector_account_objects"."released_at" IS NULL;--> statement-breakpoint
CREATE INDEX "connector_account_objects_org_idx" ON "connector_account_objects" USING btree ("org_id");
--> statement-breakpoint
REVOKE ALL ON "connector_account_objects" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON "connector_account_objects" TO levyrail_app;
--> statement-breakpoint
ALTER TABLE "connector_account_objects" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY connector_account_objects_read ON "connector_account_objects" FOR SELECT TO levyrail_app
  USING (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER connector_account_objects_no_truncate BEFORE TRUNCATE ON "connector_account_objects"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
-- The last net under the bind function: a new row is live and of a live account, on the database
-- clock; the one change is its release, once; a row goes only in an erasure of its org.
CREATE FUNCTION guard_connector_account_object() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF current_setting('levyrail.erasure', true) = 'on'
       AND EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = OLD.org_id) THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'connector_account_objects: a row is released, never deleted'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.released_at IS NOT NULL
       OR NOT EXISTS (SELECT 1 FROM public.connector_accounts a
                       WHERE a.id = NEW.account_id AND a.revoked_at IS NULL) THEN
      RAISE EXCEPTION 'connector_account_objects: a new row is live, of a live account'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.created_at := clock_timestamp();
    RETURN NEW;
  END IF;
  IF OLD.released_at IS NOT NULL OR NEW.released_at IS NULL
     OR (to_jsonb(NEW) - 'released_at') IS DISTINCT FROM (to_jsonb(OLD) - 'released_at') THEN
    RAISE EXCEPTION 'connector_account_objects: the only change is the release of a live row'
      USING ERRCODE = 'restrict_violation';
  END IF;
  NEW.released_at := clock_timestamp();
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER connector_account_objects_guard BEFORE INSERT OR UPDATE OR DELETE ON "connector_account_objects"
  FOR EACH ROW EXECUTE FUNCTION guard_connector_account_object();
--> statement-breakpoint
-- Whatever revokes an account (the revoke function, an erasure, a later move) releases its teams
-- in the same transaction. An erasure deletes them first: they name the customer's teams, and the
-- account's host changes under the same-tenant key.
CREATE FUNCTION connector_account_objects_follow() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_WHEN = 'BEFORE' THEN
    IF current_setting('levyrail.erasure', true) = 'on' AND NEW.label = 'erased'
       AND EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = OLD.org_id) THEN
      DELETE FROM public.connector_account_objects o WHERE o.account_id = OLD.id;
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL THEN
    UPDATE public.connector_account_objects o SET released_at = clock_timestamp()
      WHERE o.account_id = NEW.id AND o.released_at IS NULL;
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER connector_accounts_objects_erase BEFORE UPDATE ON "connector_accounts"
  FOR EACH ROW EXECUTE FUNCTION connector_account_objects_follow();
--> statement-breakpoint
CREATE TRIGGER connector_accounts_objects_release AFTER UPDATE OF revoked_at ON "connector_accounts"
  FOR EACH ROW EXECUTE FUNCTION connector_account_objects_follow();
--> statement-breakpoint
-- A Discord or Teams account holds no secret: the verifier's credential is the deploy's own
-- (ADR-029 §2.4, ADR-030 §2.4), so no row can exist, whoever inserts it.
CREATE FUNCTION connector_secret_not_bound() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.connector_accounts a
              WHERE a.id = NEW.account_id AND a.provider IN ('discord', 'teams')) THEN
    RAISE EXCEPTION 'connector_secrets: a discord or teams account holds no secret'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER connector_secrets_not_bound BEFORE INSERT OR UPDATE ON "connector_secrets"
  FOR EACH ROW EXECUTE FUNCTION connector_secret_not_bound();
--> statement-breakpoint
REVOKE ALL ON FUNCTION guard_connector_account_object() FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION connector_account_objects_follow() FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION connector_secret_not_bound() FROM PUBLIC;
--> statement-breakpoint
-- Binds a Discord guild (p_host, no objects) or a Teams tenant (p_host) and its teams (1 to 50
-- lower-case GUIDs, each proved by the API to be owned by the connecting person, ADR-030 §2.3) to
-- the session's org (app.org_id; never an argument), as a user of exactly that org.
-- The answer, fixed for the connect route (C2):
-- * the new account row: bound;
-- * no row (NULL): the guild, or one of the teams, is bound to another org. Nothing is written,
--   nothing of the other org is told; the route answers the generic oauth_failed.
-- * an error: anything else, as connect_connector_account() raises it (the org's own live account
--   of this guild or tenant is unique_violation; a bad input is check_violation).
CREATE FUNCTION connect_connector_binding(p_id uuid, p_actor_user uuid, p_provider text,
  p_label text, p_host text, p_object_ids text[])
RETURNS public.connector_accounts
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o uuid := public.app_current_org_id();
  r public.connector_accounts%ROWTYPE;
  c text;
BEGIN
  IF o IS NULL OR NOT EXISTS (SELECT 1 FROM public.organizations g WHERE g.id = o) THEN
    RAISE EXCEPTION 'connector binding: no organization in this session'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_actor_user IS NULL
     OR NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = p_actor_user AND u.org_id = o) THEN
    RAISE EXCEPTION 'connector binding: the actor is not a user of the organization of this session'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF num_nulls(p_id, p_provider, p_label, p_host) > 0 THEN
    RAISE EXCEPTION 'connector binding: id, provider, label and host are required'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_provider = 'discord' AND p_object_ids IS NOT NULL THEN
    RAISE EXCEPTION 'connector binding: a discord binding names no objects'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_provider = 'teams' AND NOT public.connector_ids_ok(p_object_ids,
       '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$', 50) THEN
    RAISE EXCEPTION 'connector binding: a teams binding names 1 to 50 distinct teams, each a lower-case GUID'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_provider NOT IN ('discord', 'teams') THEN
    RAISE EXCEPTION 'connector binding: only discord and teams are bound'
      USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM public.connector_accounts a
              WHERE a.org_id = o AND a.provider = p_provider AND a.host = p_host
                AND a.revoked_at IS NULL) THEN
    RAISE EXCEPTION 'connector binding: this guild or tenant is already connected'
      USING ERRCODE = 'unique_violation';
  END IF;
  BEGIN
    INSERT INTO public.connector_accounts AS a (id, org_id, provider, label, host, credential_ref,
        created_by_user_id)
      VALUES (p_id, o, p_provider, p_label, p_host, 'connector/' || p_id::text, p_actor_user)
      RETURNING a.* INTO r;
    IF p_provider = 'teams' THEN
      INSERT INTO public.connector_account_objects (account_id, org_id, provider, host, object_id)
        SELECT r.id, o, r.provider, r.host, x FROM unnest(p_object_ids) AS x;
    END IF;
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS c = CONSTRAINT_NAME;
    IF c IN ('connector_accounts_discord_guild_unique', 'connector_account_objects_live_unique') THEN
      RETURN NULL;
    END IF;
    RAISE;
  END;
  RETURN r;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION connect_connector_binding(uuid, uuid, text, text, text, text[]) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION connect_connector_binding(uuid, uuid, text, text, text, text[]) TO levyrail_app;
