import subprocess,sys,os
orig=open('/tmp/claude-0/s/017390908600/scratchpad/0060.orig').read()
muts=[
("no recipient check","IF l.allowed_recipients IS NOT NULL AND NOT ((p ->> 'pay_to') = ANY (l.allowed_recipients)) THEN","IF false THEN"),
("per_payment >=","IF v_amount > l.max_per_payment THEN","IF v_amount >= l.max_per_payment THEN"),
("no RR write","  UPDATE public.wallet_limits w SET updated_at = w.updated_at\n    WHERE w.org_id = l.org_id AND w.network = l.network AND w.asset = l.asset AND w.wallet = l.wallet;\n",""),
("released still counts","   WHERE x.kind IS DISTINCT FROM 'RELEASED';","   WHERE true;"),
("no month floor","AND s.counted_day >= m0","AND true"),
("day = any day","sum(x.counted) FILTER (WHERE x.counted_day = d), 0), coalesce(sum(x.counted), 0)","sum(x.counted), 0), coalesce(sum(x.counted), 0)"),
("wallet not in key","AND s.wallet = l.wallet AND s.counted_day","AND s.counted_day"),
("asset not in key","AND s.network = l.network AND s.asset = l.asset\n","\n"),
("settle: succeeded releases","WHEN a.execution_status = 'SUCCEEDED' THEN 'SPENT'","WHEN a.execution_status = 'SUCCEEDED' THEN 'RELEASED'"),
("settle: failed keeps","    WHEN a.execution_status = 'FAILED' THEN 'RELEASED'\n",""),
("settle: unknown spends","WHEN a.execution_status = 'SUCCEEDED' THEN 'SPENT'","WHEN a.execution_status IN ('SUCCEEDED','UNKNOWN') THEN 'SPENT'"),
("settle: authorized releases","IN ('DENIED', 'REJECTED', 'EXPIRED', 'CANCELLED', 'INVALIDATED')","IN ('AUTHORIZED', 'DENIED', 'REJECTED', 'EXPIRED', 'CANCELLED', 'INVALIDATED')"),
("settle: rejected keeps","IN ('DENIED', 'REJECTED', 'EXPIRED', 'CANCELLED', 'INVALIDATED')","IN ('DENIED', 'EXPIRED', 'INVALIDATED')"),
("settle: no trigger","CREATE TRIGGER action_events_wallet_settle AFTER INSERT ON \"action_events\"\n  FOR EACH ROW EXECUTE FUNCTION wallet_settle();","SELECT 1;"),
("hold other org","SELECT x.* INTO a FROM public.actions x WHERE x.id = p_action AND x.org_id = o;\n  IF NOT FOUND OR a.type","SELECT x.* INTO a FROM public.actions x WHERE x.id = p_action;\n  IF NOT FOUND OR a.type"),
("limit actor unchecked","     OR NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = p_actor_user AND u.org_id = o) THEN\n    RAISE EXCEPTION 'wallet limit: the actor","     OR false THEN\n    RAISE EXCEPTION 'wallet limit: the actor"),
("no lowercase","v_wallet text := lower(p_wallet);","v_wallet text := p_wallet;"),
("dup recipients ok","IF (SELECT count(DISTINCT x) FROM unnest(v_recipients) x) <> cardinality(v_recipients) THEN","IF false THEN"),
("held = total","coalesce(sum(x.amount) FILTER (WHERE x.counted_day = d AND x.kind IS NULL), 0)","coalesce(sum(x.amount) FILTER (WHERE x.counted_day = d), 0)"),
("no event row","  INSERT INTO public.wallet_limit_events","  IF false THEN INSERT INTO public.wallet_limit_events"),
]
env=dict(os.environ,DATABASE_URL="postgres://postgres:postgres@127.0.0.1:5432/postgres")
for name,a,b in muts:
    if a not in orig: print("NOT FOUND",name); continue
    m=orig.replace(a,b,1)
    if name=="no event row": m=m.replace("      r.updated_at);\n  RETURN r;","      r.updated_at); END IF;\n  RETURN r;",1)
    open('drizzle/0060_wallet_limits.sql','w').write(m)
    r=subprocess.run("npx vitest run test/wallet-limits.pg.test.ts 2>&1 | grep -E '^ +Tests|×' | head -4",shell=True,env=env,capture_output=True,text=True)
    out=r.stdout.strip().replace("\n"," | ")
    print(("RED  " if "failed" in out else "GREEN")+" "+name+" :: "+out[:230])
open('drizzle/0060_wallet_limits.sql','w').write(orig)
