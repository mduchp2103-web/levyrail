import subprocess, os
ROOT='/tmp/claude-0/s/759210590210/scratchpad/lm/packages/db'
F=ROOT+'/drizzle/0073_verification_mismatches.sql'
orig=open(F).read()
M=[
 ("same-org trigger", 'CREATE TRIGGER verification_mismatches_same_org BEFORE INSERT ON "verification_mismatches"\n  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org(\'action_id:actions\');', "SELECT 1;"),
]
env=dict(os.environ, DATABASE_URL='postgres://postgres:postgres@127.0.0.1:5432/postgres')
try:
    for name, old, new in M:
        assert orig.count(old)==1, name
        open(F,'w').write(orig.replace(old,new))
        r=subprocess.run(['pnpm','exec','vitest','run','test/verification-mismatch.pg.test.ts'],cwd=ROOT,env=env,capture_output=True,text=True)
        out=r.stdout+r.stderr
        failed=[l.strip() for l in out.splitlines() if ' × ' in l or l.strip().startswith('×')]
        print(('RED  ' if r.returncode else 'GREEN') , name, '|', len(failed), 'failed', flush=True)
finally:
    open(F,'w').write(orig)
