import subprocess,sys
F='l1/packages/db/drizzle/0068_erasure_account.sql'
orig=open(F).read()
R=lambda a,b,n=1: (lambda s: s.replace(a,b,n))
M=[
 ("hook guard: no marker", R("IF EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = OLD.org_id)\n       AND NEW.url =","IF true\n       AND NEW.url =")),
 ("no erasure lock", R("    PERFORM public.erasure_lock(o);\n","    NULL;\n")),
 ("no kill-switch hold", R("ORDER BY l.scope_key FOR SHARE;","ORDER BY l.scope_key;")),
 ("lock not required", R("IF EXISTS (SELECT 1 FROM unnest(orgs) AS x WHERE NOT public.org_locked(x)) THEN","IF false THEN")),
 ("only account org locked", R("IF EXISTS (SELECT 1 FROM unnest(orgs) AS x WHERE NOT public.org_locked(x)) THEN","IF NOT public.org_locked(orgs[1]) AND NOT public.org_locked(orgs[2]) THEN")),
 ("shared account allowed", R("AND u.person_id IS NOT NULL AND u.person_id <> p_person_id) THEN","AND false) THEN")),
 ("legal hold ignored", R("AND (h.held_until IS NULL OR h.held_until > clock_timestamp())) THEN","AND false) THEN")),
 ("ended hold still refuses", R("AND h.held_from <= clock_timestamp()\n                AND (h.held_until IS NULL OR h.held_until > clock_timestamp())) THEN",") THEN")),
 ("queued job ignored", R("IF EXISTS (SELECT 1 FROM public.jobs j WHERE j.org_id = ANY (orgs) AND j.status IN ('queued', 'claimed'))\n     OR EXISTS","IF EXISTS")),
 ("action under way ignored", R("a.execution_status IN ('QUEUED', 'DISPATCHING', 'UNKNOWN')) THEN","a.execution_status IN ('QUEUED')) THEN")),
 ("dry run writes", R("    RAISE EXCEPTION 'erase_account: counted' USING ERRCODE = 'LRE02';\n","    IF NOT p_dry_run THEN RAISE EXCEPTION 'erase_account: counted' USING ERRCODE = 'LRE02'; END IF;\n")),
 ("default is real", R("p_dry_run boolean DEFAULT true","p_dry_run boolean DEFAULT false")),
 ("children left out", R("       OR g.parent_org_id IN (SELECT u.org_id FROM public.users u WHERE u.person_id = p_person_id);",";")),
 ("keys stay live", R("FOR k IN SELECT a.id FROM public.api_keys a WHERE a.org_id = o AND a.revoked_at IS NULL ORDER BY a.id LOOP","FOR k IN SELECT a.id FROM public.api_keys a WHERE false LOOP")),
 ("sessions stay", R("DELETE FROM public.sessions s WHERE s.org_id = ANY (p_orgs) OR s.person_id = p_person;","DELETE FROM public.sessions s WHERE false;")),
 ("magic links stay", R("DELETE FROM public.magic_link_tokens m WHERE m.email = mail;","DELETE FROM public.magic_link_tokens m WHERE false;")),
 ("responses stay", R("DELETE FROM public.idempotency_keys i WHERE i.org_id = ANY (p_orgs);","DELETE FROM public.idempotency_keys i WHERE false;")),
 ("secrets stay", R("DELETE FROM public.connector_secrets s WHERE s.org_id = ANY (p_orgs);","DELETE FROM public.connector_secrets s WHERE false;")),
 ("wallet recipients stay", R("max_per_month = 0, allowed_recipients = '{}'::text[],","max_per_month = 0,")),
 ("content of the child stays", R("FROM unnest(p_orgs) AS x, LATERAL public.erasure_redact(x) AS t GROUP BY","FROM unnest(p_orgs[1:1]) AS x, LATERAL public.erasure_redact(x) AS t GROUP BY")),
 ("hook stays active", R("SET url = 'https://erased.invalid/' || w.id::text, active = false","SET url = 'https://erased.invalid/' || w.id::text, active = w.active")),
 ("connector host stays", R("        host = CASE WHEN a.host IS NULL THEN NULL ELSE 'erased-' || a.id::text || '.myshopify.com' END,\n        revoked_at","        revoked_at")),
 ("vault stays", R("WHERE s.org_id = o AND s.wrapped_dek IS NOT NULL ORDER BY s.id LOOP","WHERE false LOOP")),
 ("email stays", R("SET email = 'erased+' || p.id::text || '@erased.invalid', deleted_at = at","SET deleted_at = at")),
 ("org names stay", R("UPDATE public.organizations g SET name = 'Erased account' WHERE g.id = ANY (p_orgs);","UPDATE public.organizations g SET name = g.name WHERE g.id = ANY (p_orgs);")),
 ("sha of something else", R("encode(sha256(convert_to(mail, 'UTF8')), 'hex')","encode(sha256(convert_to(p_person::text, 'UTF8')), 'hex')")),
 ("second run erases again", R("  IF gone IS NOT NULL THEN\n","  IF false THEN\n")),
 ("no revoke", R("REVOKE ALL ON FUNCTION erasure_apply(uuid, uuid[], text, text, jsonb),\n  erase_account(uuid, text, text, boolean) FROM PUBLIC;","SELECT 1;")),
 ("operator text unchecked", R("IF NOT public.kill_switch_note_ok(p_requested_by, 200) OR NOT public.kill_switch_note_ok(p_reason, 200) THEN","IF false THEN")),
]
for name,f in M:
    m=f(orig)
    if m==orig: print("NOCHANGE",name); continue
    open(F,'w').write(m)
    try:
        r=subprocess.run("cd l1/packages/db && DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres npx vitest run test/erase-account.pg.test.ts --testTimeout 15000 2>&1 | grep -E 'Tests '",shell=True,capture_output=True,text=True)
        print(name,'=>',r.stdout.strip().replace('\n',' ')[-40:]); sys.stdout.flush()
    finally:
        open(F,'w').write(orig)
