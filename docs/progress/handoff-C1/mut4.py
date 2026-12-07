import subprocess,os
env=dict(os.environ,DATABASE_URL="postgres://postgres:postgres@127.0.0.1:5432/postgres")
p='src/actions/wallets.ts'; orig=open(p).read()
M=[("no org filter"," and s.org_id = app_current_org_id()`","`"),
("spent reads as released",'r.kind === "SPENT" ? "spent" : "released"','r.kind === "SPENT" ? "released" : "spent"'),
("HELD event joined","left join wallet_spend_events e on e.action_id = s.action_id and e.kind <> 'HELD'\n          left join x402","left join wallet_spend_events e on e.action_id = s.action_id and e.kind = 'HELD'\n          left join x402"),
("left today from the day limit",'leftToday: snap("left_today")','leftToday: snap("max_per_day")'),
("reported = approved","r.pay_to as r_pay_to","s.pay_to as r_pay_to"),
("mismatch dropped","mismatch: r.mismatch ?? []","mismatch: []"),
("counted = approved","e.counted_amount::text as counted_amount","s.amount::text as counted_amount"),
("report of another action","left join x402_reports r on r.action_id = s.action_id","left join x402_reports r on r.org_id = s.org_id"),
]
for name,a,b in M:
    if a not in orig: print("NOT FOUND",name); continue
    open(p,'w').write(orig.replace(a,b))
    r=subprocess.run("npx vitest run test/x402-receipt.pg.test.ts 2>&1 | grep -E '^ +Tests'",shell=True,env=env,capture_output=True,text=True)
    print(("RED  " if "failed" in r.stdout else "GREEN")+" "+name+" :: "+r.stdout.strip())
open(p,'w').write(orig)
