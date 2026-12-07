import subprocess,sys
F='l1/packages/db/drizzle/0066_erasure_guard_mutable.sql'
orig=open(F).read()
M=[
 ("event: never", lambda s: s.replace("IF public.erasure_pass(NEW.org_id) IS NULL THEN","IF true THEN")),
 ("event: keeps data", lambda s: s.replace("NEW.event := jsonb_build_object('erased', true, 'id', NEW.event -> 'id', 'type', NEW.event -> 'type');","NEW.event := NEW.event || '{\"erased\":true}'::jsonb;")),
 ("event: no type", lambda s: s.replace(", 'type', NEW.event -> 'type');",", 'type', 'x');")),
 ("no event trigger", lambda s: s.replace("CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON \"outbox_events\"\n  FOR EACH ROW EXECUTE FUNCTION erasure_guard_outbox_event();","SELECT 1;")),
 ("no delivery trigger", lambda s: s.replace("CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON \"outbox_deliveries\"\n  FOR EACH ROW EXECUTE FUNCTION erasure_guard('tombstone', 'error');","SELECT 1;")),
 ("idempotency insert only", lambda s: s.replace("BEFORE INSERT OR UPDATE ON \"idempotency_keys\"","BEFORE INSERT ON \"idempotency_keys\"")),
 ("idempotency update only", lambda s: s.replace("BEFORE INSERT OR UPDATE ON \"idempotency_keys\"","BEFORE UPDATE ON \"idempotency_keys\"")),
 ("webhook tombstone-less", lambda s: s.replace("CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON \"webhook_endpoints\"\n  FOR EACH ROW EXECUTE FUNCTION erasure_guard('refuse');","SELECT 1;")),
 ("no revoke", lambda s: s.replace("REVOKE ALL ON FUNCTION erasure_guard_outbox_event() FROM PUBLIC;","SELECT 1;")),
]
for name,f in [m for m in M if m[0] in ("idempotency update only","no revoke")]:
    m=f(orig)
    if m==orig: print("NOCHANGE",name); continue
    open(F,'w').write(m)
    try:
        r=subprocess.run("cd l1/packages/db && DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres npx vitest run test/erasure-guard-mutable.pg.test.ts test/erasure-guard.pg.test.ts --testTimeout 12000 2>&1 | grep -E 'Tests '",shell=True,capture_output=True,text=True)
        print(name,'=>',r.stdout.strip().replace('\n',' ')); sys.stdout.flush()
    finally:
        open(F,'w').write(orig)
