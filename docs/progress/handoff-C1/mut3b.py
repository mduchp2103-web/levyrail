import subprocess,os
env=dict(os.environ,DATABASE_URL="postgres://postgres:postgres@127.0.0.1:5432/postgres")
F={'sql':'drizzle/0062_x402_reports.sql','ts':'src/actions/execution-report.ts'}
orig={k:open(v).read() for k,v in F.items()}
muts=[
('sql',"max across assets","AND r.network = s.network AND r.asset = s.asset\n        AND r.payer = s.wallet;","AND true;"),
('sql',"max ignores payer","\n        AND r.payer = s.wallet;",";"),
('sql',"max ignores network","AND r.network = s.network AND r.asset","AND r.asset"),
('sql',"counts reported even if lower","SELECT greatest(s.amount, r.amount) INTO v_counted","SELECT r.amount INTO v_counted"),
('sql',"never counts reported","SELECT greatest(s.amount, r.amount) INTO v_counted","SELECT s.amount INTO v_counted"),
('sql',"no alert","IF m && ARRAY['network', 'asset', 'payer', 'pay_to'] THEN","IF false THEN"),
('sql',"alert on amount only","IF m && ARRAY['network', 'asset', 'payer', 'pay_to'] THEN","IF m && ARRAY['network', 'asset', 'payer', 'pay_to', 'amount'] THEN"),
('sql',"payer alert dropped","IF m && ARRAY['network', 'asset', 'payer', 'pay_to'] THEN","IF m && ARRAY['network', 'asset', 'pay_to'] THEN"),
('sql',"other type accepted","  IF NOT FOUND THEN\n    RAISE EXCEPTION 'x402_report: only an x402.payment action carries the block'\n      USING ERRCODE = 'check_violation';\n  END IF;","  IF NOT FOUND THEN RETURN NULL; END IF;"),
('sql',"amount form unchecked","IF (b ->> 'amount') !~ '^(0|[1-9][0-9]{0,77})$' THEN","IF false THEN"),
('sql',"no lowercase","lower(b ->> 'asset') <> s.asset","b ->> 'asset' <> s.asset"),
('sql',"no report trigger","CREATE TRIGGER execution_reports_x402 AFTER INSERT ON \"execution_reports\"\n  FOR EACH ROW EXECUTE FUNCTION store_x402_report();","SELECT 1;"),
('sql',"alert same-org unchecked","CREATE TRIGGER anomaly_alerts_action_same_org BEFORE INSERT ON \"anomaly_alerts\"\n  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('action_id:actions');","SELECT 1;"),
('sql',"no RLS","ALTER TABLE \"x402_reports\" ENABLE ROW LEVEL SECURITY;","SELECT 1;"),
('ts',"wrapper drops block","await tx.execute(sql`select set_config('levyrail.x402_report', ${x402}, true)`);","await tx.execute(sql`select set_config('levyrail.x402_report', ${\"\"}, true)`); void x402;"),
]
for k,name,a,b in muts:
    if a not in orig[k]: print("NOT FOUND",name); continue
    open(F[k],'w').write(orig[k].replace(a,b,1))
    r=subprocess.run("npx vitest run test/x402-report.pg.test.ts 2>&1 | grep -E '^ +Tests'",shell=True,env=env,capture_output=True,text=True)
    out=r.stdout.strip()
    print(("RED  " if "failed" in out else "GREEN")+" "+name+" :: "+out)
    open(F[k],'w').write(orig[k])
