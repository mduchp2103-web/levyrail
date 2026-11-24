CREATE TABLE "action_agents" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "action_agents_org_id_name_key" UNIQUE("org_id","name")
);
--> statement-breakpoint
CREATE TABLE "action_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"action_id" uuid NOT NULL,
	"seq" integer DEFAULT 0 NOT NULL,
	"axis" text NOT NULL,
	"from_status" text NOT NULL,
	"to_status" text NOT NULL,
	"actor_kind" text NOT NULL,
	"actor_id" uuid,
	"source" text NOT NULL,
	"reason" text,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "action_events_action_id_seq_key" UNIQUE("action_id","seq"),
	CONSTRAINT "action_events_axis_known" CHECK ("action_events"."axis" IN ('authorization', 'execution', 'verification')),
	CONSTRAINT "action_events_actor_kind_known" CHECK ("action_events"."actor_kind" IN ('agent', 'user', 'system')),
	CONSTRAINT "action_events_actor" CHECK (("action_events"."actor_kind" = 'system') = ("action_events"."actor_id" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "action_snapshots" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"action_id" uuid NOT NULL,
	"schema_version" text NOT NULL,
	"content" jsonb NOT NULL,
	"hash" text NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "action_snapshots_action_id_unique" UNIQUE("action_id"),
	CONSTRAINT "action_snapshots_hash_sha256" CHECK ("action_snapshots"."hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "actions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"workflow_id" uuid NOT NULL,
	"type" text NOT NULL,
	"agent_id" uuid NOT NULL,
	"idempotency_key" text NOT NULL,
	"fingerprint" text NOT NULL,
	"site_id" uuid NOT NULL,
	"post_id" text NOT NULL,
	"draft_version" text NOT NULL,
	"source_draft_digest" text NOT NULL,
	"snapshot_schema" text NOT NULL,
	"snapshot_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"authorization_status" text DEFAULT 'PENDING' NOT NULL,
	"execution_status" text DEFAULT 'NOT_STARTED' NOT NULL,
	"verification_status" text DEFAULT 'NOT_CHECKED' NOT NULL,
	"closed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "actions_org_id_agent_id_idempotency_key_key" UNIQUE("org_id","agent_id","idempotency_key"),
	CONSTRAINT "actions_type_known" CHECK ("actions"."type" IN ('cms.publish_post')),
	CONSTRAINT "actions_authorization_status_known" CHECK ("actions"."authorization_status" IN ('PENDING', 'AUTHORIZED', 'DENIED', 'REJECTED', 'EXPIRED', 'CANCELLED', 'INVALIDATED')),
	CONSTRAINT "actions_execution_status_known" CHECK ("actions"."execution_status" IN ('NOT_STARTED', 'QUEUED', 'DISPATCHING', 'SUCCEEDED', 'FAILED', 'UNKNOWN')),
	CONSTRAINT "actions_verification_status_known" CHECK ("actions"."verification_status" IN ('NOT_CHECKED', 'VERIFIED', 'FAILED', 'UNKNOWN')),
	CONSTRAINT "actions_fingerprint_sha256" CHECK ("actions"."fingerprint" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "actions_snapshot_hash_sha256" CHECK ("actions"."snapshot_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "actions_source_draft_digest_sha256" CHECK ("actions"."source_draft_digest" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "approvals" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"action_id" uuid NOT NULL,
	"decision" text NOT NULL,
	"approver_user_id" uuid NOT NULL,
	"snapshot_hash" text NOT NULL,
	"decided_at" timestamp with time zone NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "approvals_action_id_unique" UNIQUE("action_id"),
	CONSTRAINT "approvals_decision_known" CHECK ("approvals"."decision" IN ('approve', 'reject')),
	CONSTRAINT "approvals_snapshot_hash_sha256" CHECK ("approvals"."snapshot_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "cms_drafts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"site_id" uuid NOT NULL,
	"post_id" text NOT NULL,
	"assigned_workflow_id" uuid,
	"assigned_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cms_drafts_site_id_post_id_key" UNIQUE("site_id","post_id"),
	CONSTRAINT "cms_drafts_post_id_format" CHECK ("cms_drafts"."post_id" ~ '^[1-9][0-9]{0,18}$'),
	CONSTRAINT "cms_drafts_assignment" CHECK (("cms_drafts"."assigned_workflow_id" IS NULL) = ("cms_drafts"."assigned_at" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "cms_sites" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"base_url" text NOT NULL,
	"credential_ref" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cms_sites_org_id_base_url_key" UNIQUE("org_id","base_url"),
	CONSTRAINT "cms_sites_kind_known" CHECK ("cms_sites"."kind" IN ('wordpress')),
	CONSTRAINT "cms_sites_base_url_https" CHECK ("cms_sites"."base_url" ~ '^https://[^/?#]+(/[^?#]*)?$')
);
--> statement-breakpoint
CREATE TABLE "jobs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"action_id" uuid NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"run_after" timestamp with time zone NOT NULL,
	"lease_until" timestamp with time zone,
	"claim_token" uuid,
	"claims" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "jobs_kind_known" CHECK ("jobs"."kind" IN ('dispatch', 'reconcile', 'verify')),
	CONSTRAINT "jobs_status_known" CHECK ("jobs"."status" IN ('queued', 'claimed', 'done', 'cancelled')),
	CONSTRAINT "jobs_lease" CHECK (("jobs"."status" = 'claimed') = ("jobs"."lease_until" IS NOT NULL) AND ("jobs"."status" = 'claimed') = ("jobs"."claim_token" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "publish_attempts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"action_id" uuid NOT NULL,
	"attempt_no" integer NOT NULL,
	"site_id" uuid NOT NULL,
	"post_id" text NOT NULL,
	"snapshot_hash" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "publish_attempts_action_id_attempt_no_key" UNIQUE("action_id","attempt_no"),
	CONSTRAINT "publish_attempts_attempt_no_positive" CHECK ("publish_attempts"."attempt_no" >= 1),
	CONSTRAINT "publish_attempts_snapshot_hash_sha256" CHECK ("publish_attempts"."snapshot_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"display_name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "workflows" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"idempotency_key" text NOT NULL,
	"fingerprint" text NOT NULL,
	"site_id" uuid NOT NULL,
	"draft_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workflows_org_id_agent_id_idempotency_key_key" UNIQUE("org_id","agent_id","idempotency_key"),
	CONSTRAINT "workflows_draft_id_key" UNIQUE("draft_id"),
	CONSTRAINT "workflows_fingerprint_sha256" CHECK ("workflows"."fingerprint" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
ALTER TABLE "api_keys" DROP CONSTRAINT "api_keys_scopes_known";--> statement-breakpoint
ALTER TABLE "api_keys" ADD COLUMN "agent_id" uuid;--> statement-breakpoint
ALTER TABLE "api_keys" ADD COLUMN "user_id" uuid;--> statement-breakpoint
ALTER TABLE "action_agents" ADD CONSTRAINT "action_agents_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "action_events" ADD CONSTRAINT "action_events_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "action_events" ADD CONSTRAINT "action_events_action_id_actions_id_fk" FOREIGN KEY ("action_id") REFERENCES "public"."actions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "action_snapshots" ADD CONSTRAINT "action_snapshots_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "action_snapshots" ADD CONSTRAINT "action_snapshots_action_id_actions_id_fk" FOREIGN KEY ("action_id") REFERENCES "public"."actions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "actions" ADD CONSTRAINT "actions_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "actions" ADD CONSTRAINT "actions_workflow_id_workflows_id_fk" FOREIGN KEY ("workflow_id") REFERENCES "public"."workflows"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "actions" ADD CONSTRAINT "actions_agent_id_action_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."action_agents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "actions" ADD CONSTRAINT "actions_site_id_cms_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."cms_sites"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approvals" ADD CONSTRAINT "approvals_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approvals" ADD CONSTRAINT "approvals_action_id_actions_id_fk" FOREIGN KEY ("action_id") REFERENCES "public"."actions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approvals" ADD CONSTRAINT "approvals_approver_user_id_users_id_fk" FOREIGN KEY ("approver_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cms_drafts" ADD CONSTRAINT "cms_drafts_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cms_drafts" ADD CONSTRAINT "cms_drafts_site_id_cms_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."cms_sites"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cms_sites" ADD CONSTRAINT "cms_sites_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_action_id_actions_id_fk" FOREIGN KEY ("action_id") REFERENCES "public"."actions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "publish_attempts" ADD CONSTRAINT "publish_attempts_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "publish_attempts" ADD CONSTRAINT "publish_attempts_action_id_actions_id_fk" FOREIGN KEY ("action_id") REFERENCES "public"."actions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "publish_attempts" ADD CONSTRAINT "publish_attempts_site_id_cms_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."cms_sites"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflows" ADD CONSTRAINT "workflows_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflows" ADD CONSTRAINT "workflows_agent_id_action_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."action_agents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflows" ADD CONSTRAINT "workflows_site_id_cms_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."cms_sites"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflows" ADD CONSTRAINT "workflows_draft_id_cms_drafts_id_fk" FOREIGN KEY ("draft_id") REFERENCES "public"."cms_drafts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "actions_one_open_per_post" ON "actions" USING btree ("site_id","post_id") WHERE "actions"."closed_at" IS NULL;--> statement-breakpoint
CREATE INDEX "actions_workflow_idx" ON "actions" USING btree ("workflow_id");--> statement-breakpoint
CREATE INDEX "cms_drafts_free_idx" ON "cms_drafts" USING btree ("site_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "jobs_one_open_per_action_kind" ON "jobs" USING btree ("action_id","kind") WHERE "jobs"."status" IN ('queued', 'claimed');--> statement-breakpoint
CREATE INDEX "jobs_due_idx" ON "jobs" USING btree ("status","run_after");--> statement-breakpoint
CREATE INDEX "publish_attempts_post_idx" ON "publish_attempts" USING btree ("site_id","post_id");--> statement-breakpoint
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_agent_id_action_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."action_agents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_one_principal" CHECK ("api_keys"."agent_id" IS NULL OR "api_keys"."user_id" IS NULL);--> statement-breakpoint
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_decide_needs_user" CHECK (NOT ('approvals:decide' = ANY("api_keys"."scopes")) OR "api_keys"."user_id" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_scopes_known" CHECK (cardinality("api_keys"."scopes") > 0 AND "api_keys"."scopes" <@ ARRAY['quotes:write', 'quotes:bind', 'events:write', 'connectors:write', 'receipts:read', 'settings:write', 'workflows:write', 'actions:write', 'actions:read', 'approvals:decide']::text[]);
--> statement-breakpoint
-- LEV-002a (ADR-001). App role reads and inserts; the few allowed updates go through guarded
-- SECURITY DEFINER functions or triggers. Every table: RLS by org, same-tenant parent checks.
GRANT SELECT, INSERT ON action_agents, users, cms_sites, cms_drafts, workflows, actions, action_snapshots, approvals, action_events, jobs, publish_attempts TO levyrail_app;
--> statement-breakpoint
ALTER TABLE "action_agents" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY action_agents_tenant ON "action_agents" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER action_agents_no_truncate BEFORE TRUNCATE ON "action_agents"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
ALTER TABLE "users" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY users_tenant ON "users" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER users_no_truncate BEFORE TRUNCATE ON "users"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
ALTER TABLE "cms_sites" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY cms_sites_tenant ON "cms_sites" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER cms_sites_no_truncate BEFORE TRUNCATE ON "cms_sites"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
ALTER TABLE "cms_drafts" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY cms_drafts_tenant ON "cms_drafts" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER cms_drafts_no_truncate BEFORE TRUNCATE ON "cms_drafts"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
ALTER TABLE "workflows" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY workflows_tenant ON "workflows" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER workflows_no_truncate BEFORE TRUNCATE ON "workflows"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
ALTER TABLE "actions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY actions_tenant ON "actions" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER actions_no_truncate BEFORE TRUNCATE ON "actions"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
ALTER TABLE "action_snapshots" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY action_snapshots_tenant ON "action_snapshots" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER action_snapshots_no_truncate BEFORE TRUNCATE ON "action_snapshots"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
ALTER TABLE "approvals" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY approvals_tenant ON "approvals" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER approvals_no_truncate BEFORE TRUNCATE ON "approvals"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
ALTER TABLE "action_events" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY action_events_tenant ON "action_events" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER action_events_no_truncate BEFORE TRUNCATE ON "action_events"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
ALTER TABLE "jobs" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY jobs_tenant ON "jobs" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER jobs_no_truncate BEFORE TRUNCATE ON "jobs"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
ALTER TABLE "publish_attempts" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY publish_attempts_tenant ON "publish_attempts" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER publish_attempts_no_truncate BEFORE TRUNCATE ON "publish_attempts"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER action_agents_append_only BEFORE UPDATE OR DELETE ON "action_agents"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER users_append_only BEFORE UPDATE OR DELETE ON "users"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER cms_sites_append_only BEFORE UPDATE OR DELETE ON "cms_sites"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER workflows_append_only BEFORE UPDATE OR DELETE ON "workflows"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER action_snapshots_append_only BEFORE UPDATE OR DELETE ON "action_snapshots"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER approvals_append_only BEFORE UPDATE OR DELETE ON "approvals"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER action_events_append_only BEFORE UPDATE OR DELETE ON "action_events"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER publish_attempts_append_only BEFORE UPDATE OR DELETE ON "publish_attempts"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
-- Same tenant for parent references. Arguments: pairs 'column:table'. A user of the parent
-- (agency) org may be referenced from a client row: that is the only cross-org link allowed.
CREATE OR REPLACE FUNCTION check_refs_same_org() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  pair text;
  col text;
  tbl text;
  ref uuid;
  ref_org uuid;
BEGIN
  FOREACH pair IN ARRAY TG_ARGV LOOP
    col := split_part(pair, ':', 1);
    tbl := split_part(pair, ':', 2);
    ref := (to_jsonb(NEW) ->> col)::uuid;
    CONTINUE WHEN ref IS NULL;
    ref_org := org_of(tbl::regclass, ref);
    IF ref_org IS DISTINCT FROM NEW.org_id AND NOT (
         tbl = 'users' AND ref_org = (SELECT parent_org_id FROM organizations WHERE id = NEW.org_id)) THEN
      PERFORM reject_cross_org(col);
    END IF;
  END LOOP;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER api_keys_principal_same_org BEFORE INSERT ON "api_keys"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('agent_id:action_agents', 'user_id:users');
--> statement-breakpoint
CREATE TRIGGER cms_drafts_same_org BEFORE INSERT ON "cms_drafts"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('site_id:cms_sites');
--> statement-breakpoint
CREATE TRIGGER workflows_same_org BEFORE INSERT ON "workflows"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('agent_id:action_agents', 'site_id:cms_sites', 'draft_id:cms_drafts');
--> statement-breakpoint
CREATE TRIGGER actions_same_org BEFORE INSERT ON "actions"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('workflow_id:workflows', 'agent_id:action_agents', 'site_id:cms_sites');
--> statement-breakpoint
CREATE TRIGGER action_snapshots_same_org BEFORE INSERT ON "action_snapshots"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('action_id:actions');
--> statement-breakpoint
CREATE TRIGGER jobs_same_org BEFORE INSERT ON "jobs"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('action_id:actions');
--> statement-breakpoint
-- api_keys: the revocation stays the only change; the new principal columns are fixed too.
CREATE OR REPLACE FUNCTION guard_api_keys() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'table % is append-only: % is not allowed', TG_TABLE_NAME, TG_OP
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF current_setting('levyrail.api_key_revoke', true) IS DISTINCT FROM 'on'
     OR OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL
     OR NEW.id <> OLD.id OR NEW.org_id <> OLD.org_id OR NEW.prefix <> OLD.prefix
     OR NEW.secret_hash <> OLD.secret_hash OR NEW.scopes <> OLD.scopes
     OR NEW.created_at <> OLD.created_at
     OR NEW.agent_id IS DISTINCT FROM OLD.agent_id OR NEW.user_id IS DISTINCT FROM OLD.user_id THEN
    RAISE EXCEPTION 'api_keys: the only allowed change is a revocation through revoke_api_key()'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
DROP FUNCTION find_api_key(text);
--> statement-breakpoint
CREATE FUNCTION find_api_key(p_prefix text)
RETURNS TABLE (id uuid, org_id uuid, secret_hash text, scopes text[], revoked_at timestamptz, agent_id uuid, user_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT k.id, k.org_id, k.secret_hash, k.scopes, k.revoked_at, k.agent_id, k.user_id
  FROM public.api_keys k WHERE k.prefix = p_prefix
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION find_api_key(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION find_api_key(text) TO levyrail_app;
--> statement-breakpoint
-- cms_drafts: the only change is handing a free draft to one workflow, once.
CREATE OR REPLACE FUNCTION guard_cms_drafts() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'UPDATE' OR current_setting('levyrail.draft_assign', true) IS DISTINCT FROM 'on'
     OR OLD.assigned_workflow_id IS NOT NULL OR NEW.assigned_workflow_id IS NULL
     OR NEW.id <> OLD.id OR NEW.org_id <> OLD.org_id OR NEW.site_id <> OLD.site_id
     OR NEW.post_id <> OLD.post_id OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'cms_drafts: the only allowed change is an assignment through assign_cms_draft()'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER cms_drafts_guard BEFORE UPDATE OR DELETE ON "cms_drafts"
  FOR EACH ROW EXECUTE FUNCTION guard_cms_drafts();
--> statement-breakpoint
-- Takes the oldest free draft of a site the caller's org may see; NULL when the pool is empty.
CREATE OR REPLACE FUNCTION assign_cms_draft(p_site uuid, p_workflow uuid, p_at timestamptz) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE d uuid;
BEGIN
  SELECT c.id INTO d FROM cms_drafts c
    WHERE c.site_id = p_site AND c.assigned_workflow_id IS NULL AND app_org_visible(c.org_id)
    ORDER BY c.created_at, c.id LIMIT 1 FOR UPDATE SKIP LOCKED;
  IF d IS NULL THEN RETURN NULL; END IF;
  PERFORM set_config('levyrail.draft_assign', 'on', true);
  UPDATE cms_drafts SET assigned_workflow_id = p_workflow, assigned_at = p_at WHERE id = d;
  PERFORM set_config('levyrail.draft_assign', 'off', true);
  RETURN d;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION assign_cms_draft(uuid, uuid, timestamptz) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION assign_cms_draft(uuid, uuid, timestamptz) TO levyrail_app;
--> statement-breakpoint
-- actions: inserted in the initial state; afterwards only action_events may change the status
-- columns and closed_at (one transaction, ADR-001 §3/§5). Nothing else ever changes.
CREATE OR REPLACE FUNCTION guard_actions() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.authorization_status <> 'PENDING' OR NEW.execution_status <> 'NOT_STARTED'
       OR NEW.verification_status <> 'NOT_CHECKED' OR NEW.closed_at IS NOT NULL THEN
      RAISE EXCEPTION 'actions: a new action starts PENDING / NOT_STARTED / NOT_CHECKED'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP <> 'UPDATE' OR current_setting('levyrail.action_apply', true) IS DISTINCT FROM 'on'
     OR (to_jsonb(NEW) - ARRAY['authorization_status', 'execution_status', 'verification_status', 'closed_at'])
        IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['authorization_status', 'execution_status', 'verification_status', 'closed_at'])
     OR (OLD.closed_at IS NOT NULL AND NEW.closed_at IS DISTINCT FROM OLD.closed_at) THEN
    RAISE EXCEPTION 'actions: state changes only through action_events'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER actions_guard BEFORE INSERT OR UPDATE OR DELETE ON "actions"
  FOR EACH ROW EXECUTE FUNCTION guard_actions();
--> statement-breakpoint
-- The state machine (ADR-001 §3). Inserting an event checks from_status against the current
-- value, checks the transition, numbers it, and applies it to the action under a row lock.
CREATE OR REPLACE FUNCTION apply_action_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  a actions%ROWTYPE;
  cur text;
  ok boolean;
  auth text;
  exec text;
BEGIN
  SELECT * INTO a FROM actions WHERE id = NEW.action_id FOR UPDATE;
  IF a.org_id IS DISTINCT FROM NEW.org_id THEN PERFORM reject_cross_org('action_id'); END IF;
  cur := CASE NEW.axis WHEN 'authorization' THEN a.authorization_status
                       WHEN 'execution' THEN a.execution_status
                       ELSE a.verification_status END;
  IF NEW.from_status IS DISTINCT FROM cur THEN
    RAISE EXCEPTION 'action %: % is %, not %', a.id, NEW.axis, cur, NEW.from_status
      USING ERRCODE = 'serialization_failure';
  END IF;
  IF a.closed_at IS NOT NULL AND NEW.axis <> 'verification' THEN
    RAISE EXCEPTION 'action %: closed; only verification events may follow', a.id
      USING ERRCODE = 'check_violation';
  END IF;
  ok := CASE NEW.axis
    WHEN 'authorization' THEN
      (cur = 'PENDING' AND NEW.to_status IN ('AUTHORIZED', 'DENIED', 'REJECTED', 'EXPIRED', 'CANCELLED'))
      OR (cur = 'AUTHORIZED' AND NEW.to_status IN ('INVALIDATED', 'CANCELLED', 'EXPIRED')
          AND a.execution_status IN ('NOT_STARTED', 'QUEUED'))
    WHEN 'execution' THEN
      (cur = 'NOT_STARTED' AND NEW.to_status = 'QUEUED' AND a.authorization_status = 'AUTHORIZED')
      OR (cur = 'QUEUED' AND NEW.to_status = 'NOT_STARTED')
      OR (cur = 'QUEUED' AND NEW.to_status = 'DISPATCHING' AND a.authorization_status = 'AUTHORIZED')
      OR (cur = 'DISPATCHING' AND NEW.to_status IN ('SUCCEEDED', 'FAILED', 'UNKNOWN'))
      OR (cur = 'UNKNOWN' AND NEW.to_status IN ('SUCCEEDED', 'FAILED'))
    ELSE NEW.to_status IN ('VERIFIED', 'FAILED', 'UNKNOWN')
  END;
  IF NOT ok THEN
    RAISE EXCEPTION 'action %: % % → % is not allowed', a.id, NEW.axis, cur, NEW.to_status
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.seq := coalesce((SELECT max(seq) FROM action_events WHERE action_id = a.id), 0) + 1;
  auth := CASE WHEN NEW.axis = 'authorization' THEN NEW.to_status ELSE a.authorization_status END;
  exec := CASE WHEN NEW.axis = 'execution' THEN NEW.to_status ELSE a.execution_status END;
  PERFORM set_config('levyrail.action_apply', 'on', true);
  UPDATE actions SET
    authorization_status = auth,
    execution_status = exec,
    verification_status = CASE WHEN NEW.axis = 'verification' THEN NEW.to_status ELSE a.verification_status END,
    -- Closed once: execution concluded, or the action ended before dispatch. Never while UNKNOWN.
    closed_at = CASE
      WHEN a.closed_at IS NOT NULL THEN a.closed_at
      WHEN exec IN ('SUCCEEDED', 'FAILED') THEN NEW.occurred_at
      WHEN exec = 'NOT_STARTED' AND auth IN ('DENIED', 'REJECTED', 'EXPIRED', 'CANCELLED', 'INVALIDATED') THEN NEW.occurred_at
      ELSE NULL END
  WHERE id = a.id;
  PERFORM set_config('levyrail.action_apply', 'off', true);
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER action_events_apply BEFORE INSERT ON "action_events"
  FOR EACH ROW EXECUTE FUNCTION apply_action_event();
--> statement-breakpoint
-- One decision per action (unique), by a user of this org or its agency, on the snapshot hash
-- the action carries, while authorization is still PENDING.
CREATE OR REPLACE FUNCTION check_approval() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE a actions%ROWTYPE;
BEGIN
  SELECT * INTO a FROM actions WHERE id = NEW.action_id FOR UPDATE;
  IF a.org_id IS DISTINCT FROM NEW.org_id THEN PERFORM reject_cross_org('action_id'); END IF;
  IF a.authorization_status <> 'PENDING' THEN
    RAISE EXCEPTION 'approval: action % is %, not PENDING', a.id, a.authorization_status
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.snapshot_hash <> a.snapshot_hash THEN
    RAISE EXCEPTION 'approval: the decision was made on another snapshot than action %', a.id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER approvals_check BEFORE INSERT ON "approvals"
  FOR EACH ROW EXECUTE FUNCTION check_approval();
--> statement-breakpoint
CREATE TRIGGER approvals_same_org BEFORE INSERT ON "approvals"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('approver_user_id:users');
--> statement-breakpoint
-- An attempt only while the action is DISPATCHING, numbered 1, 2, … and at most one per
-- dispatch transition: a lost worker can never add a second attempt (ADR-001 §6).
CREATE OR REPLACE FUNCTION check_publish_attempt() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  a actions%ROWTYPE;
  dispatches integer;
  attempts integer;
BEGIN
  SELECT * INTO a FROM actions WHERE id = NEW.action_id FOR UPDATE;
  IF a.org_id IS DISTINCT FROM NEW.org_id THEN PERFORM reject_cross_org('action_id'); END IF;
  IF a.execution_status <> 'DISPATCHING' THEN
    RAISE EXCEPTION 'publish attempt: action % is %, not DISPATCHING', a.id, a.execution_status
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.site_id <> a.site_id OR NEW.post_id <> a.post_id OR NEW.snapshot_hash <> a.snapshot_hash THEN
    RAISE EXCEPTION 'publish attempt: target or snapshot differs from action %', a.id
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT count(*) INTO dispatches FROM action_events
    WHERE action_id = a.id AND axis = 'execution' AND to_status = 'DISPATCHING';
  SELECT count(*) INTO attempts FROM publish_attempts WHERE action_id = a.id;
  IF attempts >= dispatches THEN
    RAISE EXCEPTION 'publish attempt: action % already has an attempt for this dispatch', a.id
      USING ERRCODE = 'unique_violation';
  END IF;
  IF NEW.attempt_no <> attempts + 1 THEN
    RAISE EXCEPTION 'publish attempt: number must be %', attempts + 1 USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER publish_attempts_check BEFORE INSERT ON "publish_attempts"
  FOR EACH ROW EXECUTE FUNCTION check_publish_attempt();
--> statement-breakpoint
-- Approval evidence at commit time (Brief 21): AUTHORIZED needs an approve decision on the same
-- snapshot, and QUEUED needs a dispatch job of the action. Deferred, so the order of inserts in
-- the transaction does not matter, but nothing commits without the evidence.
CREATE OR REPLACE FUNCTION check_action_event_evidence() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.axis = 'authorization' AND NEW.to_status = 'AUTHORIZED' AND NOT EXISTS (
       SELECT 1 FROM approvals p JOIN actions a ON a.id = p.action_id
       WHERE p.action_id = NEW.action_id AND p.decision = 'approve' AND p.snapshot_hash = a.snapshot_hash) THEN
    RAISE EXCEPTION 'action %: AUTHORIZED without an approve decision on its snapshot', NEW.action_id
      USING ERRCODE = 'check_violation';
  END IF;
  -- Judged on the state at commit: if the action is still QUEUED, a runnable (queued or
  -- claimed) dispatch job must exist; a job cancelled in the same transaction does not count.
  IF NEW.axis = 'execution' AND NEW.to_status = 'QUEUED'
     AND (SELECT a.execution_status FROM actions a WHERE a.id = NEW.action_id) = 'QUEUED'
     AND NOT EXISTS (
       SELECT 1 FROM jobs j WHERE j.action_id = NEW.action_id AND j.kind = 'dispatch'
         AND j.status IN ('queued', 'claimed')) THEN
    RAISE EXCEPTION 'action %: QUEUED without a runnable dispatch job', NEW.action_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER action_events_evidence AFTER INSERT ON "action_events"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_action_event_evidence();
--> statement-breakpoint
-- The same invariant when a dispatch job ends without any action event (Codex, #58 at 9c9b411):
-- at commit, an action that is still QUEUED or DISPATCHING keeps a runnable (queued or claimed)
-- dispatch job. QUEUED needs it to be dispatched; DISPATCHING needs it so that an expired lease
-- leads claim_jobs to reconciliation. Ending the job is fine once the action has left both
-- states in the same transaction (outcome recorded, blocked before dispatch, lease expired).
CREATE OR REPLACE FUNCTION check_dispatch_job_end() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE exec text;
BEGIN
  SELECT a.execution_status INTO exec FROM actions a WHERE a.id = NEW.action_id;
  IF exec IN ('QUEUED', 'DISPATCHING') AND NOT EXISTS (
       SELECT 1 FROM jobs j WHERE j.action_id = NEW.action_id AND j.kind = 'dispatch'
         AND j.status IN ('queued', 'claimed')) THEN
    RAISE EXCEPTION 'action %: % without a runnable dispatch job', NEW.action_id, exec
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER jobs_dispatch_end AFTER UPDATE ON "jobs"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (NEW.kind = 'dispatch' AND NEW.status IN ('done', 'cancelled') AND OLD.status IN ('queued', 'claimed'))
  EXECUTE FUNCTION check_dispatch_job_end();
--> statement-breakpoint
-- jobs change only through claim_jobs(), assert_job_claim() and finish_job().
CREATE OR REPLACE FUNCTION guard_jobs() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'queued' OR NEW.lease_until IS NOT NULL OR NEW.claim_token IS NOT NULL OR NEW.claims <> 0 THEN
      RAISE EXCEPTION 'jobs: a new job starts queued' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP <> 'UPDATE' OR current_setting('levyrail.job_change', true) IS DISTINCT FROM 'on'
     OR NEW.id <> OLD.id OR NEW.org_id <> OLD.org_id OR NEW.kind <> OLD.kind
     OR NEW.action_id <> OLD.action_id OR NEW.created_at <> OLD.created_at
     OR OLD.status IN ('done', 'cancelled') THEN
    RAISE EXCEPTION 'jobs: changes only through claim_jobs() and finish_job()'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER jobs_guard BEFORE INSERT OR UPDATE OR DELETE ON "jobs"
  FOR EACH ROW EXECUTE FUNCTION guard_jobs();
--> statement-breakpoint
-- Claims due jobs (FOR UPDATE SKIP LOCKED, lease, a fresh claim_token each time; ADR-001a).
-- An expired DISPATCH lease, in the same transaction:
--  * no publish attempt yet  → nothing was sent (attempts are written before the CMS call):
--    the dispatch job is claimed again with a new token; the action stays QUEUED;
--  * the action is DISPATCHING (an attempt is open) → the job is cancelled, a read-only
--    reconcile job takes its place, and execution goes DISPATCHING → UNKNOWN (lease_expired).
--    No path leads to a second dispatch from there.
-- A worker holding an old token can no longer pass assert_job_claim() or finish_job().
CREATE OR REPLACE FUNCTION claim_jobs(p_limit integer, p_now timestamptz, p_lease_seconds integer)
RETURNS TABLE (job_id uuid, org_id uuid, kind text, action_id uuid, claims integer, claim_token uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  j jobs%ROWTYPE;
  lease timestamptz := p_now + make_interval(secs => p_lease_seconds);
  token uuid;
  new_id uuid;
  exec text;
BEGIN
  PERFORM set_config('levyrail.job_change', 'on', true);
  FOR j IN
    SELECT * FROM jobs x
    WHERE (x.status = 'queued' AND x.run_after <= p_now)
       OR (x.status = 'claimed' AND x.lease_until <= p_now)
    ORDER BY x.run_after, x.id
    LIMIT p_limit
    FOR UPDATE OF x SKIP LOCKED
  LOOP
    token := gen_random_uuid();
    IF j.status = 'claimed' AND j.kind = 'dispatch'
       AND EXISTS (SELECT 1 FROM publish_attempts a WHERE a.action_id = j.action_id) THEN
      UPDATE jobs SET status = 'cancelled', lease_until = NULL, claim_token = NULL WHERE id = j.id;
      SELECT a.execution_status INTO exec FROM actions a WHERE a.id = j.action_id;
      IF exec = 'DISPATCHING' THEN
        INSERT INTO action_events (id, org_id, action_id, axis, from_status, to_status, actor_kind, actor_id, source, reason, occurred_at)
          VALUES (gen_random_uuid(), j.org_id, j.action_id, 'execution', 'DISPATCHING', 'UNKNOWN', 'system', NULL,
                  'claim_jobs', 'lease_expired', p_now);
      END IF;
      new_id := gen_random_uuid();
      INSERT INTO jobs (id, org_id, kind, action_id, status, run_after, lease_until, claim_token, claims)
        VALUES (new_id, j.org_id, 'reconcile', j.action_id, 'queued', p_now, NULL, NULL, 0);
      UPDATE jobs SET status = 'claimed', lease_until = lease, claim_token = token, claims = 1 WHERE id = new_id;
      job_id := new_id; org_id := j.org_id; kind := 'reconcile'; action_id := j.action_id;
      claims := 1; claim_token := token;
    ELSE
      UPDATE jobs SET status = 'claimed', lease_until = lease, claim_token = token, claims = j.claims + 1 WHERE id = j.id;
      job_id := j.id; org_id := j.org_id; kind := j.kind; action_id := j.action_id;
      claims := j.claims + 1; claim_token := token;
    END IF;
    RETURN NEXT;
  END LOOP;
  PERFORM set_config('levyrail.job_change', 'off', true);
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION claim_jobs(integer, timestamptz, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION claim_jobs(integer, timestamptz, integer) TO levyrail_app;
--> statement-breakpoint
-- Fencing: locks the job row for the rest of the caller's transaction (so claim_jobs cannot take
-- it meanwhile) and checks it is still this worker's live claim FOR THIS ACTION OF THIS ORG.
-- Raises otherwise.
CREATE OR REPLACE FUNCTION assert_job_claim(p_job uuid, p_token uuid, p_kind text, p_action uuid, p_org uuid, p_now timestamptz)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE j jobs%ROWTYPE;
BEGIN
  SELECT * INTO j FROM jobs WHERE id = p_job AND app_org_visible(org_id) FOR UPDATE;
  IF j.id IS NULL OR j.kind <> p_kind OR j.status <> 'claimed'
     OR j.claim_token IS DISTINCT FROM p_token OR j.lease_until <= p_now
     OR j.action_id IS DISTINCT FROM p_action OR j.org_id IS DISTINCT FROM p_org THEN
    RAISE EXCEPTION 'job %: not a live % claim for this token, action and org', p_job, p_kind
      USING ERRCODE = 'lock_not_available';
  END IF;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION assert_job_claim(uuid, uuid, text, uuid, uuid, timestamptz) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION assert_job_claim(uuid, uuid, text, uuid, uuid, timestamptz) TO levyrail_app;
--> statement-breakpoint
-- Ends a job of an org the caller may see. A claimed job needs its current token; a queued job
-- (never claimed) may be cancelled without one, e.g. when the action is cancelled before dispatch.
CREATE OR REPLACE FUNCTION finish_job(p_job uuid, p_status text, p_token uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE n integer;
BEGIN
  IF p_status NOT IN ('done', 'cancelled') THEN
    RAISE EXCEPTION 'finish_job: status must be done or cancelled' USING ERRCODE = 'check_violation';
  END IF;
  PERFORM set_config('levyrail.job_change', 'on', true);
  UPDATE jobs SET status = p_status, lease_until = NULL, claim_token = NULL
    WHERE id = p_job AND app_org_visible(org_id)
      AND (status = 'queued' OR (status = 'claimed' AND claim_token = p_token));
  GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM set_config('levyrail.job_change', 'off', true);
  RETURN n = 1;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION finish_job(uuid, text, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION finish_job(uuid, text, uuid) TO levyrail_app;
