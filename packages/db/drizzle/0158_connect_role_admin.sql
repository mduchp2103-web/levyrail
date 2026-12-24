-- C2-F-ROLE-01 (ADR-017 §2.2): connecting a connector is an `admin` action. 0083's check of a
-- connect flow asked for a live session of the user in the org and an unlocked org, but not the
-- user's role, so a viewer or an approver could begin and complete an OAuth connect (Notion,
-- Shopify, Webflow, Search Console) or a Slack install. The check now also asks that the user is
-- an owner or an admin of the org, the rule woocommerce_connect_allowed (0143) already adds.
-- Every begin and complete of an OAuth, Slack install or WooCommerce connect FLOW calls this
-- function, and the complete reads it again at the callback: a user demoted after the start is
-- refused there too, and the flow is used up. The direct paths (connect_connector_account,
-- install_slack_workspace, revoke_*) are not flows and are not covered here: their routes check
-- the role (C2), the database check there is a follow-up. The role is read without a lock, as in
-- 0143: a demotion that commits during the callback's own statement may still lose the race
-- (ADR-017 §2.4 asks the lock only for approvals, policy, kill switch and wallet limits).
CREATE OR REPLACE FUNCTION oauth_connect_allowed(p_org uuid, p_user uuid, p_session uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT EXISTS (
           SELECT 1 FROM public.sessions s
             JOIN public.users u ON u.id = s.user_id AND u.org_id = s.org_id
            WHERE s.id = p_session AND s.org_id = p_org AND s.user_id = p_user
              AND u.role IN ('owner', 'admin')
              AND s.revoked_at IS NULL AND s.expires_at > clock_timestamp()
              AND NOT EXISTS (SELECT 1 FROM public.people p
                               WHERE p.id = s.person_id AND p.deleted_at IS NOT NULL))
         AND NOT public.org_locked(p_org)
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION oauth_connect_allowed(uuid, uuid, uuid) FROM PUBLIC;
