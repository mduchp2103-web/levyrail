-- The move (issue #1570 part C; ADR-030 §2.3 D-t5, ADR-029 D-d4, both approved): a new delegated
-- connect by an owner of a team moves that team only; a new successful install of the bot in a
-- guild moves the guild.
-- * connect_connector_binding() for teams moves a named team that is live under another org's
--   account instead of answering no row: the old row is released `moved`, the new row inserted,
--   one transaction, under locks on the teams taken in a fixed order (no deadlock between two
--   crossing moves). Every team it is given was proved owned by the connecting person (ADR-030
--   §2.3 point 3), so in the database a teams bind is always an owner's connect.
-- * The old org gets one connector_account_events row per old account (`connector.moved`,
--   `owner_connect`): no person, no team, no text (kept by erasure, as 0086). It reads which team
--   from its own released row (`released_reason = 'moved'`), under its RLS; erasure deletes that.
-- * An old account left with no live team is revoked with `revoked_reason = 'moved'` and no person.
-- * Discord: the guild's live account under another org is revoked `moved` the same way, with one
--   event for that org, under a lock on the guild; this org's account is then inserted.
--   The account guard allows that change from the move only, and its erasure branch accepts it.
ALTER TABLE "connector_account_events" DROP CONSTRAINT "connector_account_events_kind_known";--> statement-breakpoint
ALTER TABLE "connector_account_events" DROP CONSTRAINT "connector_account_events_reason_known";--> statement-breakpoint
ALTER TABLE "connector_accounts" DROP CONSTRAINT "connector_accounts_revoked";--> statement-breakpoint
ALTER TABLE "connector_account_objects" ADD COLUMN "released_reason" text;--> statement-breakpoint
ALTER TABLE "connector_accounts" ADD COLUMN "revoked_reason" text;--> statement-breakpoint
ALTER TABLE "connector_account_events" ADD CONSTRAINT "connector_account_events_kind_reason" CHECK (("connector_account_events"."kind" = 'connector.moved') = ("connector_account_events"."reason" = 'owner_connect'));--> statement-breakpoint
ALTER TABLE "connector_account_events" ADD CONSTRAINT "connector_account_events_kind_known" CHECK ("connector_account_events"."kind" IN ('connector.needs_reconnect', 'connector.moved'));--> statement-breakpoint
ALTER TABLE "connector_account_events" ADD CONSTRAINT "connector_account_events_reason_known" CHECK ("connector_account_events"."reason" IN ('invalid_grant', 'owner_connect'));--> statement-breakpoint
-- Rows released before this migration were released by their account's revoke.
ALTER TABLE "connector_account_objects" DISABLE TRIGGER connector_account_objects_guard;--> statement-breakpoint
UPDATE "connector_account_objects" SET "released_reason" = 'revoked' WHERE "released_at" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "connector_account_objects" ENABLE TRIGGER connector_account_objects_guard;--> statement-breakpoint
ALTER TABLE "connector_account_objects" ADD CONSTRAINT "connector_account_objects_released_reason" CHECK (("connector_account_objects"."released_at" IS NULL AND "connector_account_objects"."released_reason" IS NULL)
        OR ("connector_account_objects"."released_at" IS NOT NULL AND "connector_account_objects"."released_reason" IN ('revoked', 'moved')));--> statement-breakpoint
ALTER TABLE "connector_accounts" ADD CONSTRAINT "connector_accounts_revoked" CHECK (("connector_accounts"."revoked_at" IS NULL AND "connector_accounts"."revoked_by_user_id" IS NULL AND "connector_accounts"."revoked_reason" IS NULL)
        OR ("connector_accounts"."revoked_at" IS NOT NULL AND "connector_accounts"."revoked_by_user_id" IS NOT NULL AND "connector_accounts"."revoked_reason" IS NULL)
        OR ("connector_accounts"."revoked_at" IS NOT NULL AND "connector_accounts"."revoked_by_user_id" IS NULL AND "connector_accounts"."revoked_reason" = 'moved' AND "connector_accounts"."provider" IN ('teams', 'discord')));
--> statement-breakpoint
-- As in 0138, with the move and an erasure of a moved account.
CREATE OR REPLACE FUNCTION guard_connector_account() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'connector_accounts: a row is never deleted' USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.revoked_at IS NOT NULL THEN
      RAISE EXCEPTION 'connector_accounts: a new account is live' USING ERRCODE = 'check_violation';
    END IF;
    IF (SELECT u.org_id FROM public.users u WHERE u.id = NEW.created_by_user_id) IS DISTINCT FROM NEW.org_id THEN
      PERFORM public.reject_cross_org('created_by_user_id');
    END IF;
    NEW.created_at := clock_timestamp();
    RETURN NEW;
  END IF;
  IF current_setting('levyrail.erasure', true) = 'on' THEN
    IF EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = OLD.org_id)
       AND NEW.label = 'erased'
       AND NEW.host IS NOT DISTINCT FROM public.connector_erased_host(OLD.provider, OLD.id, OLD.host)
       AND NEW.revoked_at IS NOT NULL
       AND (OLD.revoked_at IS NULL
            OR (NEW.revoked_at = OLD.revoked_at
                AND (NEW.revoked_by_user_id = OLD.revoked_by_user_id OR OLD.revoked_reason = 'moved')))
       AND (OLD.revoked_reason = 'moved'
            OR (SELECT u.org_id FROM public.users u WHERE u.id = NEW.revoked_by_user_id) IS NOT DISTINCT FROM NEW.org_id)
       AND (to_jsonb(NEW) - 'label' - 'host' - 'revoked_at' - 'revoked_by_user_id')
           = (to_jsonb(OLD) - 'label' - 'host' - 'revoked_at' - 'revoked_by_user_id') THEN
      -- an account moved away keeps "no person" (erasure names its creator for a live one)
      IF OLD.revoked_reason = 'moved' THEN NEW.revoked_by_user_id := NULL; END IF;
      NEW.provider_account_id := CASE WHEN OLD.provider_account_id IS NOT NULL THEN '0' END;
      NEW.allowed_object_ids := CASE WHEN OLD.allowed_object_ids IS NULL THEN NULL
        WHEN OLD.provider = 'airtable' THEN ARRAY['app00000000000000'] ELSE ARRAY['0'] END;
      RETURN NEW;
    END IF;
  END IF;
  -- The move (D-t5): a live Teams account left with no live team is revoked by no person, only
  -- inside connect_connector_binding(), on the database clock. Nothing else of the row moves.
  IF current_setting('levyrail.connector_move', true) = 'on'
     AND OLD.revoked_at IS NULL AND OLD.provider IN ('teams', 'discord')
     AND NEW.revoked_at IS NOT NULL AND NEW.revoked_by_user_id IS NULL AND NEW.revoked_reason = 'moved'
     AND (to_jsonb(NEW) - 'revoked_at' - 'revoked_reason') = (to_jsonb(OLD) - 'revoked_at' - 'revoked_reason') THEN
    NEW.revoked_at := clock_timestamp();
    RETURN NEW;
  END IF;
  -- The one other change: a live search_console account is marked needs_reconnect, once, on
  -- the database clock (ADR-011b §2.5). Nothing else of the row moves with it.
  IF OLD.needs_reconnect_at IS NULL AND NEW.needs_reconnect_at IS NOT NULL
     AND OLD.revoked_at IS NULL AND OLD.provider = 'search_console'
     AND (to_jsonb(NEW) - 'needs_reconnect_at') = (to_jsonb(OLD) - 'needs_reconnect_at') THEN
    NEW.needs_reconnect_at := clock_timestamp();
    RETURN NEW;
  END IF;
  IF OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL
     OR (to_jsonb(NEW) - 'revoked_at' - 'revoked_by_user_id')
        IS DISTINCT FROM (to_jsonb(OLD) - 'revoked_at' - 'revoked_by_user_id') THEN
    RAISE EXCEPTION 'connector_accounts: the only change is the revoke of a live account'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF (SELECT u.org_id FROM public.users u WHERE u.id = NEW.revoked_by_user_id) IS DISTINCT FROM NEW.org_id THEN
    PERFORM public.reject_cross_org('revoked_by_user_id');
  END IF;
  NEW.revoked_at := clock_timestamp();
  RETURN NEW;
END
$$;
--> statement-breakpoint
-- As in 0139 (bindings); a release names its reason (`revoked` unless the move says `moved`).
CREATE OR REPLACE FUNCTION guard_connector_account_object() RETURNS trigger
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
    IF NEW.released_at IS NOT NULL OR NEW.released_reason IS NOT NULL
       OR NOT EXISTS (SELECT 1 FROM public.connector_accounts a
                       WHERE a.id = NEW.account_id AND a.revoked_at IS NULL) THEN
      RAISE EXCEPTION 'connector_account_objects: a new row is live, of a live account'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.created_at := clock_timestamp();
    RETURN NEW;
  END IF;
  IF OLD.released_at IS NOT NULL OR NEW.released_at IS NULL
     OR (to_jsonb(NEW) - 'released_at' - 'released_reason')
        IS DISTINCT FROM (to_jsonb(OLD) - 'released_at' - 'released_reason') THEN
    RAISE EXCEPTION 'connector_account_objects: the only change is the release of a live row'
      USING ERRCODE = 'restrict_violation';
  END IF;
  -- `moved` only from the move; any other release is the account's revoke
  IF NEW.released_reason IS DISTINCT FROM 'moved'
     OR current_setting('levyrail.connector_move', true) IS DISTINCT FROM 'on' THEN
    NEW.released_reason := 'revoked';
  END IF;
  NEW.released_at := clock_timestamp();
  RETURN NEW;
END
$$;
--> statement-breakpoint
-- As in 0139 (bindings), but a guild or a named team live under another org's account is moved
-- (D-d4, D-t5) instead of answering no row: a moved team row is released `moved`, a moved guild's
-- account revoked `moved`, each old account's org gets one `connector.moved` event, and an old
-- Teams account left with no team is revoked `moved`. Every binding runs in READ COMMITTED, under
-- a lock on the guild or on each team, and the org's own live account is checked after them. The
-- no-row answer stays for a conflict those locks leave out; none is expected.
CREATE OR REPLACE FUNCTION connect_connector_binding(p_id uuid, p_actor_user uuid, p_provider text,
  p_label text, p_host text, p_object_ids text[])
RETURNS public.connector_accounts
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o uuid := public.app_current_org_id();
  r public.connector_accounts%ROWTYPE;
  c text;
  t text;
  old uuid;
  olds uuid[];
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
  -- A fresh snapshot after each lock: another org's rows are read as committed.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'connector binding: a binding is made only in a READ COMMITTED transaction'
      USING ERRCODE = 'invalid_transaction_state';
  END IF;
  IF p_provider = 'teams' THEN
    -- One lock per team, in a fixed order: two crossing moves never deadlock.
    FOR t IN SELECT x FROM unnest(p_object_ids) AS x ORDER BY x LOOP
      PERFORM pg_advisory_xact_lock(hashtextextended('connector_team:' || p_host || ':' || t, 0));
    END LOOP;
  ELSE
    PERFORM pg_advisory_xact_lock(hashtextextended('connector_guild:' || p_host, 0));
  END IF;
  -- The org's own live account, read after the locks: a second bind of the same guild or tenant
  -- by this org that waited on the first sees its commit (C4 nit on #1597).
  IF EXISTS (SELECT 1 FROM public.connector_accounts a
              WHERE a.org_id = o AND a.provider = p_provider AND a.host = p_host
                AND a.revoked_at IS NULL) THEN
    RAISE EXCEPTION 'connector binding: this guild or tenant is already connected'
      USING ERRCODE = 'unique_violation';
  END IF;
  BEGIN
    IF p_provider = 'discord' THEN
      -- The move (D-d4): the guild's live account under another org is revoked `moved`, with one
      -- `connector.moved` event for that org, before this org's account is inserted.
      PERFORM set_config('levyrail.connector_move', 'on', true);
      FOR old IN UPDATE public.connector_accounts a SET revoked_at = clock_timestamp(), revoked_reason = 'moved'
                  WHERE a.provider = 'discord' AND a.host = p_host AND a.revoked_at IS NULL AND a.org_id <> o
                 RETURNING a.id LOOP
        INSERT INTO public.connector_account_events (id, org_id, account_id, kind, reason, occurred_at)
          SELECT gen_random_uuid(), a.org_id, a.id, 'connector.moved', 'owner_connect', clock_timestamp()
            FROM public.connector_accounts a WHERE a.id = old;
      END LOOP;
      PERFORM set_config('levyrail.connector_move', 'off', true);
    END IF;
    INSERT INTO public.connector_accounts AS a (id, org_id, provider, label, host, credential_ref,
        created_by_user_id)
      VALUES (p_id, o, p_provider, p_label, p_host, 'connector/' || p_id::text, p_actor_user)
      RETURNING a.* INTO r;
    IF p_provider = 'teams' THEN
      PERFORM set_config('levyrail.connector_move', 'on', true);
      WITH moved AS (
        UPDATE public.connector_account_objects x SET released_at = clock_timestamp(), released_reason = 'moved'
         WHERE x.provider = 'teams' AND x.host = p_host AND x.object_id = ANY (p_object_ids)
           AND x.released_at IS NULL AND x.org_id <> o
        RETURNING x.account_id)
      SELECT array_agg(DISTINCT m.account_id ORDER BY m.account_id) INTO olds FROM moved m;
      FOREACH old IN ARRAY coalesce(olds, '{}'::uuid[]) LOOP
        INSERT INTO public.connector_account_events (id, org_id, account_id, kind, reason, occurred_at)
          SELECT gen_random_uuid(), a.org_id, a.id, 'connector.moved', 'owner_connect', clock_timestamp()
            FROM public.connector_accounts a WHERE a.id = old;
        IF NOT EXISTS (SELECT 1 FROM public.connector_account_objects y
                        WHERE y.account_id = old AND y.released_at IS NULL) THEN
          UPDATE public.connector_accounts a SET revoked_at = clock_timestamp(), revoked_reason = 'moved'
            WHERE a.id = old;
        END IF;
      END LOOP;
      PERFORM set_config('levyrail.connector_move', 'off', true);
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
