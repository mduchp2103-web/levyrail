import subprocess,os
os.chdir('/tmp/claude-0/s/017390908600/scratchpad/tk/packages/db')
SQL="drizzle/0070_trial_key_expiry.sql"; TS="src/api/keys.ts"
M=[
(SQL,"k.expires_at IS NOT NULL AND k.expires_at <= statement_timestamp()\n","false\n","lookup never expired"),
(SQL,"k.expires_at IS NOT NULL AND k.expires_at <= statement_timestamp()\n","k.expires_at IS NOT NULL\n","lookup: every trial key expired"),
(SQL,"      AND (k.expires_at IS NULL OR k.expires_at > statement_timestamp());","      ;","count includes expired"),
(SQL,"      AND (k.expires_at IS NULL OR k.expires_at > statement_timestamp());","      AND k.expires_at IS NULL;","count skips unexpired trial"),
(SQL,"     OR NEW.expires_at IS DISTINCT FROM OLD.expires_at\n","","guard lets expires_at change"),
(SQL,"  IF NEW.agent_id IS NULL THEN","  IF false THEN","human key may expire"),
(SQL,"  IF NEW.expires_at IS DISTINCT FROM NEW.created_at + interval '24 hours' THEN","  IF false THEN","any lifetime"),
(SQL,"  IF NEW.expires_at IS DISTINCT FROM NEW.created_at + interval '24 hours' THEN","  IF NEW.expires_at > NEW.created_at + interval '24 hours' THEN","shorter lifetime allowed"),
(SQL,"              NEW.created_at, NEW.expires_at);","              NEW.created_at, NULL);","event without expiry"),
(SQL,"CREATE TRIGGER api_keys_expiry BEFORE INSERT ON \"api_keys\"\n  FOR EACH ROW EXECUTE FUNCTION check_api_key_expiry();","SELECT 1;","no expiry trigger"),
(SQL,"REVOKE ALL ON FUNCTION find_api_key(text) FROM PUBLIC;","SELECT 1;","lookup left to PUBLIC"),
(TS,'  if (row.expired !== false) throw new ApiKeyError("expired");','',"verify ignores expired"),
(TS,"  if (trial && options.agentId === undefined)","  if (false as boolean)","trial human not refused in TS"),
(TS,"        ...(trial ? { expiresAt: sql`now() + interval '24 hours'` } : {}),","","trial flag ignored"),
(TS,"key: `${prefix}_${secret}`, expiresAt: row.expiresAt }","key: `${prefix}_${secret}`, expiresAt: null }","expiresAt not returned"),
]
bad=0
for f,a,b,name in M:
    s=open(f).read()
    if a not in s: print("NOT FOUND",name); bad+=1; continue
    open(f,'w').write(s.replace(a,b,1))
    r=subprocess.run("npx vitest run test/trial-key.pg.test.ts 2>&1 | grep -cE '×|FAIL'",shell=True,capture_output=True,text=True,env={**os.environ,"DATABASE_URL":"postgres://postgres:postgres@127.0.0.1:5432/postgres"})
    red=int(r.stdout.strip() or 0)>0
    open(f,'w').write(s)
    print(("RED  " if red else "GREEN"),name,flush=True); bad+=(not red)
print("survivors:",bad)
