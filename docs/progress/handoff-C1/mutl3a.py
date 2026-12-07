import subprocess,sys
F='l1/packages/db/drizzle/0067_erasure_redact.sql'
orig=open(F).read()
R=lambda a,b: (lambda s: s.replace(a,b))
M=[
 ("guard: no marker needed", R("IF p_old ->> 'org_id' IS NULL OR NOT EXISTS (\n       SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = (p_old ->> 'org_id')::uuid) THEN","IF false THEN")),
 ("guard: marker of any org", R("SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = (p_old ->> 'org_id')::uuid) THEN","SELECT 1 FROM public.org_content_erasures e) THEN")),
 ("guard: no setting needed", R("IF current_setting('levyrail.erasure', true) = 'on' THEN","IF true THEN")),
 ("guard: other columns free", R("RETURN n > 0 AND p_old = p_new;","RETURN n > 0;")),
 ("guard: any content value", R("OR (p_new -> c.col) IS DISTINCT FROM public.erasure_tombstone(c.kind, p_old -> c.col, p_old ->> 'id')) THEN","OR false) THEN")),
 ("guard: null becomes tombstone", R("AND (jsonb_typeof(p_old -> c.col) = 'null'\n            OR","AND (false\n            OR")),
 ("redact: no marker needed", R("IF p_org IS NULL OR NOT EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = p_org) THEN","IF p_org IS NULL THEN")),
 ("redact: setting left on", R("  PERFORM set_config('levyrail.erasure', 'off', true);\n","")),
 ("redact: operator reason too", R("CASE WHEN t.name = 'kill_switches' THEN ' AND actor_kind = ''user''' ELSE '' END","''")),
 ("redact: counts unchanged rows", R("WHERE org_id = $1 AND (%s)%s', t.name, sets, conds,","WHERE org_id = $1 AND (%s IS NOT NULL OR true)%s', t.name, sets, conds,")),
 ("no revoke functions", R("REVOKE ALL ON FUNCTION erasure_tombstone(text, jsonb, text), erasure_change_ok(text, jsonb, jsonb),\n  erasure_redact(uuid) FROM PUBLIC;","SELECT 1;")),
 ("catalog readable", R('REVOKE ALL ON "erasure_columns" FROM PUBLIC;','GRANT SELECT ON "erasure_columns" TO levyrail_app;')),
 ("catalog not append-only", R('CREATE TRIGGER erasure_columns_append_only BEFORE UPDATE OR DELETE ON "erasure_columns"\n  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();','SELECT 1;')),
 ("catalog misses a column", R(", ('wallet_limit_events', 'after', 'plain', 2)","")),
 ("agent name plain", R("('action_agents', 'name', 'id', 1)","('action_agents', 'name', 'plain', 1)")),
 ("event loses type", R("'id', p_old -> 'id', 'type', p_old -> 'type')","'id', p_old -> 'id')")),
 ("text tombstone for jsonb", R("ELSE '{\"erased\":true}'::jsonb END","ELSE to_jsonb('erased'::text) END")),
]
for name,f in M:
    m=f(orig)
    if m==orig: print("NOCHANGE",name); continue
    open(F,'w').write(m)
    try:
        r=subprocess.run("cd l1/packages/db && DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres npx vitest run test/erasure-redact.pg.test.ts --testTimeout 12000 2>&1 | grep -E 'Tests '",shell=True,capture_output=True,text=True)
        print(name,'=>',r.stdout.strip().replace('\n',' ')); sys.stdout.flush()
    finally:
        open(F,'w').write(orig)
