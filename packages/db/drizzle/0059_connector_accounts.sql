CREATE TABLE "connector_accounts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"label" text NOT NULL,
	"host" text,
	"credential_ref" text NOT NULL,
	"created_by_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_by_user_id" uuid,
	CONSTRAINT "connector_accounts_credential_ref_unique" UNIQUE("credential_ref"),
	CONSTRAINT "connector_accounts_provider_known" CHECK ("connector_accounts"."provider" IN ('stripe', 'shopify', 'notion', 'gmail', 'slack')),
	CONSTRAINT "connector_accounts_label" CHECK (char_length("connector_accounts"."label") BETWEEN 1 AND 80 AND "connector_accounts"."label" !~ '[[:cntrl:]]' AND btrim("connector_accounts"."label") <> ''),
	CONSTRAINT "connector_accounts_host" CHECK (CASE "connector_accounts"."provider" WHEN 'shopify'
        THEN "connector_accounts"."host" IS NOT NULL AND "connector_accounts"."host" ~ '^[a-z0-9][a-z0-9-]{0,59}\.myshopify\.com$'
        ELSE "connector_accounts"."host" IS NULL END),
	CONSTRAINT "connector_accounts_ref" CHECK ("connector_accounts"."credential_ref" = 'connector/' || "connector_accounts"."id"::text),
	CONSTRAINT "connector_accounts_revoked" CHECK (("connector_accounts"."revoked_at" IS NULL) = ("connector_accounts"."revoked_by_user_id" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "connector_evidence_keys" (
	"org_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"object_id" text NOT NULL,
	"action_id" uuid NOT NULL,
	"verification_result_id" uuid NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "connector_evidence_keys_pk" PRIMARY KEY("org_id","provider","object_id"),
	CONSTRAINT "connector_evidence_keys_provider_known" CHECK ("connector_evidence_keys"."provider" IN ('stripe', 'shopify', 'notion', 'gmail', 'slack')),
	CONSTRAINT "connector_evidence_keys_object" CHECK (char_length("connector_evidence_keys"."object_id") BETWEEN 1 AND 300 AND "connector_evidence_keys"."object_id" !~ '[[:cntrl:]]')
);
--> statement-breakpoint
CREATE TABLE "connector_secrets" (
	"account_id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"key_id" text NOT NULL,
	"nonce" "bytea" NOT NULL,
	"ciphertext" "bytea" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "connector_secrets_key_id" CHECK ("connector_secrets"."key_id" ~ '^[a-z0-9_-]{1,32}$'),
	CONSTRAINT "connector_secrets_sizes" CHECK (octet_length("connector_secrets"."nonce") = 12 AND octet_length("connector_secrets"."ciphertext") BETWEEN 17 AND 4112)
);
--> statement-breakpoint
ALTER TABLE "connector_accounts" ADD CONSTRAINT "connector_accounts_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connector_accounts" ADD CONSTRAINT "connector_accounts_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connector_accounts" ADD CONSTRAINT "connector_accounts_revoked_by_user_id_users_id_fk" FOREIGN KEY ("revoked_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connector_evidence_keys" ADD CONSTRAINT "connector_evidence_keys_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connector_evidence_keys" ADD CONSTRAINT "connector_evidence_keys_action_id_actions_id_fk" FOREIGN KEY ("action_id") REFERENCES "public"."actions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connector_evidence_keys" ADD CONSTRAINT "connector_evidence_keys_verification_result_id_verification_results_id_fk" FOREIGN KEY ("verification_result_id") REFERENCES "public"."verification_results"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connector_secrets" ADD CONSTRAINT "connector_secrets_account_id_connector_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."connector_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connector_secrets" ADD CONSTRAINT "connector_secrets_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "connector_accounts_live_unique" ON "connector_accounts" USING btree ("org_id","provider") WHERE "connector_accounts"."revoked_at" IS NULL;--> statement-breakpoint
CREATE INDEX "connector_evidence_keys_action_idx" ON "connector_evidence_keys" USING btree ("action_id");
--> statement-breakpoint
-- F1 connectors (docs/debut/f1-connectors-spec.md §5, §5a; issue #789).
-- * connector_accounts: a customer's read-only account at a provider. Written only by
--   connect_connector_account() and revoke_connector_account(), as a user of exactly the
--   session's org (an agent key has no user). A row changes once (revoke) and is never deleted.
-- * connector_secrets: the sealed secret of a live account; deleted at revoke. The tenant role
--   has no privilege on the table: connector_secret_for() is the only read, for the session's
--   org and its live account of one provider.
-- * connector_evidence_keys: one provider object verifies at most one action per org. Written
--   only by the trigger of verification_results, for a connector_read row that passed.
REVOKE ALL ON "connector_accounts", "connector_secrets", "connector_evidence_keys" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON "connector_accounts", "connector_evidence_keys" TO levyrail_app;
--> statement-breakpoint
ALTER TABLE "connector_accounts" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "connector_secrets" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "connector_evidence_keys" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY connector_accounts_read ON "connector_accounts" FOR SELECT TO levyrail_app
  USING (app_org_visible(org_id));
--> statement-breakpoint
CREATE POLICY connector_evidence_keys_read ON "connector_evidence_keys" FOR SELECT TO levyrail_app
  USING (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER connector_evidence_keys_append_only BEFORE UPDATE OR DELETE ON "connector_evidence_keys"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER connector_evidence_keys_no_truncate BEFORE TRUNCATE ON "connector_evidence_keys"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER connector_evidence_keys_same_org BEFORE INSERT ON "connector_evidence_keys"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('action_id:actions', 'verification_result_id:verification_results');
--> statement-breakpoint
CREATE TRIGGER connector_accounts_no_truncate BEFORE TRUNCATE ON "connector_accounts"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER connector_secrets_same_org BEFORE INSERT OR UPDATE ON "connector_secrets"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('account_id:connector_accounts');
--> statement-breakpoint
-- The last net under the two functions: strict same-org users (a user of exactly org_id, not
-- of its agency), the database clock, one change only (the revoke), no delete.
CREATE FUNCTION guard_connector_account() RETURNS trigger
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
CREATE TRIGGER connector_accounts_guard BEFORE INSERT OR UPDATE OR DELETE ON "connector_accounts"
  FOR EACH ROW EXECUTE FUNCTION guard_connector_account();
--> statement-breakpoint
-- Connects an account of the session's org (app.org_id; never an argument) with its sealed
-- secret, as a user of exactly that org. The caller chooses the id because the seal binds it.
CREATE FUNCTION connect_connector_account(p_id uuid, p_actor_user uuid, p_provider text,
  p_label text, p_host text, p_key_id text, p_nonce bytea, p_ciphertext bytea)
RETURNS public.connector_accounts
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o uuid := public.app_current_org_id();
  r public.connector_accounts%ROWTYPE;
BEGIN
  IF o IS NULL OR NOT EXISTS (SELECT 1 FROM public.organizations g WHERE g.id = o) THEN
    RAISE EXCEPTION 'connector account: no organization in this session'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_actor_user IS NULL
     OR NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = p_actor_user AND u.org_id = o) THEN
    RAISE EXCEPTION 'connector account: the actor is not a user of the organization of this session'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF num_nulls(p_id, p_provider, p_label, p_key_id, p_nonce, p_ciphertext) > 0 THEN
    RAISE EXCEPTION 'connector account: id, provider, label and the sealed secret are required'
      USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM public.connector_accounts a
              WHERE a.org_id = o AND a.provider = p_provider AND a.revoked_at IS NULL) THEN
    RAISE EXCEPTION 'connector account: this provider is already connected'
      USING ERRCODE = 'unique_violation';
  END IF;
  INSERT INTO public.connector_accounts AS a (id, org_id, provider, label, host, credential_ref, created_by_user_id)
    VALUES (p_id, o, p_provider, p_label, p_host, 'connector/' || p_id::text, p_actor_user)
    RETURNING a.* INTO r;
  INSERT INTO public.connector_secrets (account_id, org_id, key_id, nonce, ciphertext, created_at)
    VALUES (p_id, o, p_key_id, p_nonce, p_ciphertext, r.created_at);
  RETURN r;
END
$$;
--> statement-breakpoint
-- Revokes a live account of the session's org and deletes its secret. An account that is
-- already revoked is returned as it is; one of another org is not found.
CREATE FUNCTION revoke_connector_account(p_actor_user uuid, p_account uuid)
RETURNS public.connector_accounts
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o uuid := public.app_current_org_id();
  r public.connector_accounts%ROWTYPE;
BEGIN
  IF o IS NULL OR NOT EXISTS (SELECT 1 FROM public.organizations g WHERE g.id = o) THEN
    RAISE EXCEPTION 'connector account: no organization in this session'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_actor_user IS NULL
     OR NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = p_actor_user AND u.org_id = o) THEN
    RAISE EXCEPTION 'connector account: the actor is not a user of the organization of this session'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT a.* INTO r FROM public.connector_accounts a
    WHERE a.id = p_account AND a.org_id = o FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'connector account: not found' USING ERRCODE = 'no_data_found';
  END IF;
  IF r.revoked_at IS NULL THEN
    UPDATE public.connector_accounts a SET revoked_at = clock_timestamp(), revoked_by_user_id = p_actor_user
      WHERE a.id = r.id RETURNING a.* INTO r;
  END IF;
  DELETE FROM public.connector_secrets s WHERE s.account_id = r.id;
  RETURN r;
END
$$;
--> statement-breakpoint
-- The sealed secret of the session's org's live account of one provider (the worker's port).
-- No row: nothing is connected (the port answers no_credential).
CREATE FUNCTION connector_secret_for(p_provider text)
RETURNS TABLE (account_id uuid, org_id uuid, provider text, host text, key_id text, nonce bytea, ciphertext bytea)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT a.id, a.org_id, a.provider, a.host, s.key_id, s.nonce, s.ciphertext
    FROM public.connector_accounts a
    JOIN public.connector_secrets s ON s.account_id = a.id AND s.org_id = a.org_id
   WHERE a.org_id = public.app_current_org_id() AND a.provider = p_provider AND a.revoked_at IS NULL;
$$;
--> statement-breakpoint
-- A connector_read row that passed takes the key of its provider object; a key that another
-- action holds refuses the row (spec §4a.3). The verifier looks first, so this is the last net.
CREATE FUNCTION claim_connector_evidence_key() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  prov text;
  obj text;
  holder uuid;
BEGIN
  IF jsonb_typeof(NEW.evidence -> 'provider') = 'string' THEN prov := NEW.evidence ->> 'provider'; END IF;
  IF jsonb_typeof(NEW.evidence -> 'object_id') = 'string' THEN obj := NEW.evidence ->> 'object_id'; END IF;
  IF prov IS NULL OR obj IS NULL THEN
    RAISE EXCEPTION 'connector evidence: a pass names its provider and object_id'
      USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO public.connector_evidence_keys (org_id, provider, object_id, action_id, verification_result_id)
    VALUES (NEW.org_id, prov, obj, NEW.action_id, NEW.id)
    ON CONFLICT (org_id, provider, object_id) DO NOTHING;
  SELECT k.action_id INTO holder FROM public.connector_evidence_keys k
    WHERE k.org_id = NEW.org_id AND k.provider = prov AND k.object_id = obj;
  IF holder IS DISTINCT FROM NEW.action_id THEN
    RAISE EXCEPTION 'connector evidence: object_reused: this object already verified another action'
      USING ERRCODE = 'unique_violation';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER verification_results_connector_key AFTER INSERT ON "verification_results"
  FOR EACH ROW WHEN (NEW."check" = 'connector_read' AND NEW.result = 'pass')
  EXECUTE FUNCTION claim_connector_evidence_key();
--> statement-breakpoint
REVOKE ALL ON FUNCTION guard_connector_account(), claim_connector_evidence_key(),
  connect_connector_account(uuid, uuid, text, text, text, text, bytea, bytea),
  revoke_connector_account(uuid, uuid), connector_secret_for(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION
  connect_connector_account(uuid, uuid, text, text, text, text, bytea, bytea),
  revoke_connector_account(uuid, uuid), connector_secret_for(text) TO levyrail_app;
