import subprocess, os, sys
ROOT='/tmp/claude-0/s/759210590210/scratchpad/oa/packages/db'
F=ROOT+'/drizzle/0072_oauth_identities.sql'
orig=open(F).read()
M=[
 ("backstop other person", "    IF v_linked IS DISTINCT FROM v_person THEN", "    IF false THEN"),
]
M0=[
 ("binding clause", "      AND (m.identity_provider IS NULL OR m.binding_hash = p_binding_hash)\n", ""),
 ("flow provider match", " AND f.provider = p_provider\n", "\n"),
 ("flow single use", "      AND f.consumed_at IS NULL AND f.expires_at > clock_timestamp()\n    RETURNING f.id", "      AND f.expires_at > clock_timestamp()\n    RETURNING f.id"),
 ("flow expiry", "      AND f.consumed_at IS NULL AND f.expires_at > clock_timestamp()\n    RETURNING f.id", "      AND f.consumed_at IS NULL\n    RETURNING f.id"),
 ("identity_conflict check", "    RETURN 'identity_conflict';", "    NULL;"),
 ("consume skips identity tokens", "    AND m.identity_provider IS NULL\n  RETURNING m.email", "  RETURNING m.email"),
 ("create counts links only", "\n      AND m.identity_provider IS NULL;", ";"),
 ("erasure flows", "  DELETE FROM public.oauth_flows f WHERE f.org_id = ANY (p_orgs);", "  DELETE FROM public.oauth_flows f WHERE false;"),
 ("erasure identities", "  DELETE FROM public.user_identities i WHERE i.person_id = p_person;", "  DELETE FROM public.user_identities i WHERE false;"),
 ("erasure identity tokens", "       OR (m.identity_provider, m.identity_subject) IN\n          (SELECT i.provider, i.subject FROM public.user_identities i WHERE i.person_id = p_person);", ";"),
 ("known identity wins over email", "      SELECT p.id, p.deleted_at INTO v_person, v_deleted FROM public.people p WHERE p.id = v_known;", "      SELECT p.id, p.deleted_at INTO v_person, v_deleted FROM public.people p WHERE p.email = v_email;"),
 ("backstop other person", "    IF v_linked IS DISTINCT FROM v_person THEN", "    IF false THEN"),
 ("second subject backstop", "    EXCEPTION WHEN unique_violation THEN\n      RAISE EXCEPTION 'identity_conflict: the person has another identity of this provider'\n        USING ERRCODE = 'LRS03';", "    EXCEPTION WHEN unique_violation THEN\n      NULL;"),
 ("grant to app", "  oauth_complete_login(text, text, text, text, text, text, text, interval) TO levyrail_auth;", "  oauth_complete_login(text, text, text, text, text, text, text, interval) TO levyrail_auth, levyrail_app;"),
 ("rls flows", 'ALTER TABLE "oauth_flows" ENABLE ROW LEVEL SECURITY;', 'SELECT 1;'),
 ("revoke 8-arg sign-in", "REVOKE ALL ON FUNCTION sign_in_with_magic_link(text, text, text, interval, integer, numeric, text, text) FROM PUBLIC;", "SELECT 1;"),
 ("link identity", "        VALUES (gen_random_uuid(), v_person, v_idp, v_subject, t, t)\n        ON CONFLICT (provider, subject) DO NOTHING;", "        SELECT gen_random_uuid(), v_person, v_idp, v_subject, t, t WHERE false;"),
 ("last_used_at", "SET last_used_at = greatest(i.last_used_at, clock_timestamp())", "SET last_used_at = i.last_used_at"),
 ("token ttl bound", "AND p_token_ttl <= interval '60 seconds'", "AND p_token_ttl <= interval '1 hour'"),
]
env=dict(os.environ, DATABASE_URL='postgres://postgres:postgres@127.0.0.1:5432/postgres')
try:
    for name, old, new in M:
        assert orig.count(old)==1, name
        open(F,'w').write(orig.replace(old,new))
        r=subprocess.run(['pnpm','exec','vitest','run','test/oauth-login.pg.test.ts','test/erase-account.pg.test.ts','test/magic-links.pg.test.ts'],cwd=ROOT,env=env,capture_output=True,text=True)
        out=r.stdout+r.stderr
        failed=[l.strip() for l in out.splitlines() if ' × ' in l or l.strip().startswith('×')]
        print(('RED  ' if r.returncode else 'GREEN') , name, '|', len(failed), 'failed', flush=True)
finally:
    open(F,'w').write(orig)
