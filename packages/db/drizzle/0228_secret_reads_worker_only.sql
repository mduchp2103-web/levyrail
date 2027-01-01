-- ADR-015 §2.7: the secrets of a site, a connector and a Slack installation are read
-- by the worker's role only. No route reads one of them, and the API's
-- process also holds the key that opens them. As 0107 did for record_verification: levyrail_app loses
-- the right, levyrail_worker has it by itself. The worker must log in as levyrail_worker (§2.4) before
-- this runs. The bodies do not change.
REVOKE EXECUTE ON FUNCTION cms_site_secret_for(uuid) FROM levyrail_app;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION cms_site_secret_for(uuid) TO levyrail_worker;--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION connector_secret_for(text) FROM levyrail_app;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION connector_secret_for(text) TO levyrail_worker;--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION connector_secret_for(text,text) FROM levyrail_app;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION connector_secret_for(text,text) TO levyrail_worker;--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION slack_installation_secret_for() FROM levyrail_app;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION slack_installation_secret_for() TO levyrail_worker;
