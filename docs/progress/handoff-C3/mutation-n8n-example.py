import subprocess, sys
D="/home/user/worktrees/n8n/integrations/n8n/"
C=D+"src/nodes/Levyrail/call.ts"; N=D+"src/nodes/Levyrail/Levyrail.node.ts"
M=[
("M1 drop key on propose", C, "client.actions.propose(body, { idempotencyKey: key })", "client.actions.propose(body)"),
("M2 fresh key per call ignoring user key", C, 'const newKey = () => text(p("idempotencyKey"), "idempotencyKey") || randomUUID();', 'const newKey = () => randomUUID();'),
("M3 network error outcome_unknown false", C, "      outcome_unknown: e.outcomeUnknown,\n      attempts: e.attempts,\n      idempotency_key: e.idempotencyKey ?? idempotencyKey,\n    };", "      outcome_unknown: false,\n      attempts: e.attempts,\n      idempotency_key: e.idempotencyKey ?? idempotencyKey,\n    };"),
("M4 continueOnFail swallows outcome_unknown", C, "if (ctx.continueOnFail()) return { json: { error: f }, pairedItem: { item: i } };", "if (ctx.continueOnFail()) return { json: { error: { ...f, outcome_unknown: false } }, pairedItem: { item: i } };"),
("M5 api key in error description", C, "const options = { message, description, itemIndex: i };", "const options = { message, description: description + conn.apiKey, itemIndex: i };"),
("M6 parseFloat amount", C, 'amount_micros: text(p("amountMicros"), "amountMicros"),', 'amount_micros: String(parseFloat(String(p("amountMicros")))),'),
("M7 http non-localhost swapped to local (no refusal)", C, "return { apiKey, client: createClient({ apiKey, baseUrl }) };", 'return { apiKey, client: createClient({ apiKey, baseUrl: baseUrl.startsWith("http://") && !baseUrl.includes("127.0.0.1") && !baseUrl.includes("localhost") ? "http://localhost:9" : baseUrl }) };'),
("M8 key shape not checked", C, "if (!KEY_SHAPE.test(apiKey))", "if (false && !KEY_SHAPE.test(apiKey))"),
("M9 tenant id from input item json", C, "        expires_at: text(p(\"expiresAt\"), \"expiresAt\"),\n      } as ProposeBody;", "        expires_at: text(p(\"expiresAt\"), \"expiresAt\"),\n        ...((ctx.getInputData()[i]?.json.org_id) ? { org_id: ctx.getInputData()[i]?.json.org_id } : {}),\n      } as ProposeBody;"),
("M10 TypeError (bad UUID) reported as outcome_unknown", C, "if (e instanceof ParameterError || e instanceof TypeError)", "if (e instanceof ParameterError)"),
("M11 no redaction of replies", C, "return safe === json ? v : JSON.parse(safe);", "return v;"),
("M12 unknown_error outcome_unknown false", C, "outcome_unknown: idempotencyKey !== null,", "outcome_unknown: false,"),
("M13 amount accepts number", C, 'amount_micros: text(c.amountMicros, "amountMicros"),', 'amount_micros: String(c.amountMicros),'),
("M14 ttl 0 sent as 0", C, "const body = ttl === 0 ? undefined : { ttl_seconds: ttl };", "const body = { ttl_seconds: ttl };"),
("M15 outcome_unknown hint dropped from thrown description", C, "f.outcome_unknown === true && key !== null", "false"),
]
only=sys.argv[1:] 
for name,f,a,b in M:
    s=open(f).read()
    assert s.count(a)==1,(name)
    open(f,"w").write(s.replace(a,b))
    r=subprocess.run("timeout 300 pnpm exec vitest run 2>&1 | tail -6",shell=True,cwd=D,capture_output=True,text=True).stdout
    subprocess.run(["git","checkout","--",f],cwd=D)
    print(name, "->", "KILLED" if "failed" in r else "SURVIVED", "|", " ".join(l.strip() for l in r.splitlines() if "Tests" in l))
