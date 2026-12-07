import subprocess,os
env=dict(os.environ,DATABASE_URL="postgres://postgres:postgres@127.0.0.1:5432/postgres")
F={'sql':'drizzle/0061_wallet_recheck.sql','decide':'src/actions/decide.ts','tok':'src/actions/execution-token.ts','m60':'drizzle/0060_wallet_limits.sql'}
orig={k:open(v).read() for k,v in F.items()}
muts=[
('sql',"recipient unchecked","(l.allowed_recipients IS NOT NULL AND NOT (s.pay_to = ANY (l.allowed_recipients)))","false"),
('sql',"per-payment unchecked","OR s.amount > l.max_per_payment","OR false"),
('sql',"zero per-payment ok (all-zero case)","OR l.max_per_payment = 0 OR l.max_per_day = 0 OR l.max_per_month = 0","OR false"),
('sql',"zero day ok","OR l.max_per_day = 0","OR false"),
('sql',"zero month ok","OR l.max_per_month = 0","OR false"),
('sql',"no token trigger","CREATE TRIGGER execution_tokens_wallet BEFORE INSERT ON \"execution_tokens\"\n  FOR EACH ROW EXECUTE FUNCTION check_execution_token_wallet();","SELECT 1;"),
('sql',"missing hold passes","    RETURN 'wallet_hold_missing';","    RETURN NULL;"),
('sql',"recheck any org","WHERE x.id = p_action AND x.org_id = o;","WHERE x.id = p_action;"),
('sql',"day total compared","     OR s.amount > l.max_per_payment","     OR s.amount > l.max_per_payment OR s.amount > l.max_per_day"),
('decide',"approval skips recheck","a.type === X402_PAYMENT_ACTION_TYPE ? await recheckWallet(tx, a.id) : null","null"),
('tok',"token refusal not committed","      if (!stopped) throw e;\n      return { refused: \"wallet_limit_changed\" };","      throw e;"),
('m60',"expired keeps hold","IN ('DENIED', 'REJECTED', 'EXPIRED', 'CANCELLED', 'INVALIDATED')","IN ('DENIED', 'REJECTED', 'CANCELLED', 'INVALIDATED')"),
('m60',"invalidated keeps hold","IN ('DENIED', 'REJECTED', 'EXPIRED', 'CANCELLED', 'INVALIDATED')","IN ('DENIED', 'REJECTED', 'EXPIRED', 'CANCELLED')"),
]
for k,name,a,b in muts:
    if a not in orig[k]: print("NOT FOUND",name); continue
    open(F[k],'w').write(orig[k].replace(a,b,1))
    r=subprocess.run("npx vitest run test/wallet-recheck.pg.test.ts 2>&1 | grep -E '^ +Tests'",shell=True,env=env,capture_output=True,text=True)
    out=r.stdout.strip()
    print(("RED  " if "failed" in out else "GREEN")+" "+name+" :: "+out)
    open(F[k],'w').write(orig[k])
