-- F10-6: what only the worker does, only the worker's role may do. No route calls one of these; the API's
-- process also holds the key that opens what the three secret reads give. As 0107 did for
-- record_verification: levyrail_app loses the right, levyrail_worker has it by itself. The worker must
-- therefore log in as levyrail_worker (ADR-015 §4) before this runs.
REVOKE EXECUTE ON FUNCTION assert_job_claim(uuid,uuid,text,uuid,uuid,timestamp with time zone) FROM levyrail_app;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION assert_job_claim(uuid,uuid,text,uuid,uuid,timestamp with time zone) TO levyrail_worker;--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION auth_housekeeping() FROM levyrail_app;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION auth_housekeeping() TO levyrail_worker;--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION claim_chat_deliveries(integer) FROM levyrail_app;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION claim_chat_deliveries(integer) TO levyrail_worker;--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION claim_chat_prompt_edits(integer) FROM levyrail_app;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION claim_chat_prompt_edits(integer) TO levyrail_worker;--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION claim_due_deliveries(integer) FROM levyrail_app;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION claim_due_deliveries(integer) TO levyrail_worker;--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION claim_jobs(integer,timestamp with time zone,integer) FROM levyrail_app;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION claim_jobs(integer,timestamp with time zone,integer) TO levyrail_worker;--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION claim_jobs(integer,timestamp with time zone,integer,text[]) FROM levyrail_app;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION claim_jobs(integer,timestamp with time zone,integer,text[]) TO levyrail_worker;--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION cms_site_secret_for(uuid) FROM levyrail_app;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION cms_site_secret_for(uuid) TO levyrail_worker;--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION connector_secret_for(text) FROM levyrail_app;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION connector_secret_for(text) TO levyrail_worker;--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION connector_secret_for(text,text) FROM levyrail_app;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION connector_secret_for(text,text) TO levyrail_worker;--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION finish_chat_delivery(uuid,integer,text,text,text,integer) FROM levyrail_app;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION finish_chat_delivery(uuid,integer,text,text,text,integer) TO levyrail_worker;--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION finish_chat_prompt_edit(uuid,integer,text,text,integer) FROM levyrail_app;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION finish_chat_prompt_edit(uuid,integer,text,text,integer) TO levyrail_worker;--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION mark_connector_needs_reconnect(uuid,text) FROM levyrail_app;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION mark_connector_needs_reconnect(uuid,text) TO levyrail_worker;--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION record_verification_mismatch(uuid,text[],integer) FROM levyrail_app;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION record_verification_mismatch(uuid,text[],integer) TO levyrail_worker;--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION scan_anomalies() FROM levyrail_app;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION scan_anomalies() TO levyrail_worker;--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION slack_installation_secret_for() FROM levyrail_app;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION slack_installation_secret_for() TO levyrail_worker;--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION vat_info_store(uuid,uuid,uuid,text,timestamp with time zone,text,jsonb,text,timestamp with time zone) FROM levyrail_app;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION vat_info_store(uuid,uuid,uuid,text,timestamp with time zone,text,jsonb,text,timestamp with time zone) TO levyrail_worker;--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION worker_heartbeat(text,text) FROM levyrail_app;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION worker_heartbeat(text,text) TO levyrail_worker;
