-- Hand-written. F13-16 (f2 spec §2 step 5): a chat account can release its own links.
-- release_chat_identity: called by the provider's webhook with no org, for the account the provider
-- names as the sender. It revokes every `pending` or `live` identity of that account, in whatever
-- org, for good, as revoke_chat_identity (0074) does for the person in the dashboard; an open prompt
-- of such an identity then decides nothing (0077, 0088). It returns nothing, so the caller cannot tell
-- whether a link existed. The row locks make it wait for a confirmation under way and release that too.
-- Lock order: only release against release is ordered (by id). erasure_apply deletes and
-- revoke_slack_installation revokes the identities of an org in no stated order, so one of them and a
-- release of an account with two or more open links can deadlock. Postgres then ends one of the two and
-- nothing of that one is kept: a release that lost leaves the bot silent and the person sends /unlink
-- again; an erasure or a Slack revoke that lost fails whole and is run again.
-- chat_identities_open_external_idx: the release finds the account's open links without reading the table.
CREATE INDEX "chat_identities_open_external_idx" ON "chat_identities" USING btree ("provider","external_id") WHERE "chat_identities"."state" IN ('pending', 'live');--> statement-breakpoint
CREATE FUNCTION release_chat_identity(p_provider text, p_external_id text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF public.app_current_org_id() IS NOT NULL THEN
    RAISE EXCEPTION 'release_chat_identity: the caller acts for no organization'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- In one order, so that two releases of one account never wait for each other.
  PERFORM 1 FROM public.chat_identities i
    WHERE i.provider = p_provider AND i.external_id = p_external_id AND i.state IN ('pending', 'live')
    ORDER BY i.id FOR UPDATE;
  UPDATE public.chat_identities i SET state = 'revoked', revoked_at = clock_timestamp()
    WHERE i.provider = p_provider AND i.external_id = p_external_id AND i.state IN ('pending', 'live');
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION release_chat_identity(text, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION release_chat_identity(text, text) TO levyrail_app;
