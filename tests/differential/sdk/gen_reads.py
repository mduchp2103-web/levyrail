import hashlib, hmac, sys
from pathlib import Path
src = Path(__file__).with_name("gen_proofs.py").read_text(); exec(src[:src.index("def draw():")])
import levyrail as L, levyrail._anchor_onchain as A
ADDR, TX, BH = "0x" + "ab" * 20, "0x" + "cd" * 32, "0x" + "ef" * 32
SA, SIG = "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T", "5" * 87
SOL, DEV = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"
T = 1797000000
E0 = an["cases"][0]["anchor"]; P0 = __import__("levyrail._anchor", fromlist=["x"])._parse_entry(E0)
def rpc(result): return '{"jsonrpc":"2.0","id":@ID@,"result":' + json.dumps(result) + "}"
def spoil(t):
    c = R.random()
    if c < .15: return '{"jsonrpc":"2.0","id":@ID@,"error":' + R.choice(['{"code":-32015}', '{"code":-32601,"message":"x"}', "null", '"x"', '{"code":"-32015"}', '{"code":-32015.0}', '{"code":true}']) + "}"
    if c < .3: return R.choice(["", "null", "[]", "{}", "\ufeff" + t, t + " ", t + "x", t.replace("@ID@", "7"), t.replace("@ID@", "@ID@.0"), t.replace("@ID@", '"@ID@"'), t.replace('"2.0"', "2.0"), t.replace('"2.0"', '"1.0"'), "NaN", t.replace(":null", ":NaN"), t[:-1] + ',"result":null}', t[:-1] + ',"error":null}', '{"jsonrpc":"2.0","id":@ID@}', "[" * 3000, t.replace('"blockNumber"', '"\\u0062lockNumber"')])
    i = R.randrange(len(t)); return t[:i] + R.choice(["", "0", " ", '"', "f", "F", "-", "e1", ".0"]) + t[i + R.choice([0, 1]):]
ERC = ["", "", "", "", "00", "80218021802180218021802180218021", "0780218021802180218021802180218021", "626173650400" + "80218021802180218021802180218021", "62617365" + "04" + "00" + "8021" * 8, "62617365" + "05" + "00" + "8021" * 8, "8021" * 9, "a" ]
def evm():
    data = A.evm_anchor_data(P0) + R.choice(ERC)
    if R.random() < .1: data = data.upper().replace("0X", "0x")
    tx = {"hash": TX, "from": ADDR, "to": ADDR, "value": "0x0", "input": data, "blockNumber": "0x64", "blockHash": BH}
    rc_ = {"status": "0x1", "transactionHash": TX, "blockHash": BH, "blockNumber": "0x64"}
    fin, blk = {"number": "0x70", "hash": "0x" + "11" * 32, "timestamp": "0x1"}, {"number": "0x64", "hash": BH, "timestamp": hex(T)}
    a = {"eth_chainId": "0x2105", "eth_getTransactionByHash": tx, "eth_getTransactionReceipt": rc_, "finalized": fin, "eth_getBlockByNumber": blk}
    return "eip155:8453", TX, ADDR, a
def sol():
    memo = {"programId": A.MEMO_PROGRAM, "parsed": A.solana_anchor_memo(P0)}
    budget = {"programId": "ComputeBudget111111111111111111111111111111", "accounts": [], "data": "3"}
    ins = R.choice([[memo], [budget, memo], [budget, budget, memo], [memo, memo]])
    t = {"slot": 5000, "version": R.choice(["legacy", 0]), "meta": {"err": None, "innerInstructions": []}, "transaction": {"signatures": [SIG], "message": {"accountKeys": [{"pubkey": SA, "signer": True}, {"pubkey": A.MEMO_PROGRAM, "signer": False}], "instructions": ins}}}
    a = {"getGenesisHash": "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d", "getTransaction": t if R.random() < .85 else None, "getBlockTime": T, "getSignatureStatuses": {"context": {"slot": 1}, "value": [R.choice([None, {"confirmationStatus": "confirmed"}, {"confirmationStatus": "finalized"}, {"confirmationStatus": None}])]}}
    return SOL, SIG, SA, a
TIMES = ["2026-12-01T00:00:00.000Z"] * 6 + ["2026-12-11T14:40:00Z", "2026-12-11T14:39:59.999Z", "2026-12-11T14:40:00.001Z", "2026-12-11T16:40:00+02:00", "2027-01-01T00:00:00Z", "1970-01-01T00:00:00Z", "1969-12-31T23:59:59Z", "2026-02-29T00:00:00Z", "2026-12-01t00:00:00z", "2026-12-01", "", None, 5]
def onchain():
    chain, tx, addr, a = R.choice([evm, evm, sol])()
    ent = {"chain": chain, "tx": tx, "status": "anchored", "block": "100", "block_time": "2026-12-11T14:40:00.000Z"}
    if R.random() < .08: ent = mutate(ent, 1)
    txt = {k: rpc(v) for k, v in a.items()}
    if R.random() < .75:
        k = R.choice(list(a)); one = {"v": a[k]}; txt[k] = rpc(mutate(one, 1).get("v")) if R.random() < .75 else spoil(txt[k])
    if R.random() < .12: k = R.choice(list(a)); one = {"v": a[k]}; txt[k] = rpc(mutate(one).get("v"))
    if R.random() < .06: addr = tweak(addr)
    put("onchain", chain, anchor=mutate(E0, 1) if R.random() < .05 else E0, entry=ent, addr=addr, url=R.choice(["https://rpc.example"] * 20 + ["http://127.0.0.1:1", "http://rpc.example", "http://localhost", "https://", "HTTPS://rpc.example", "http://[::1]:5", "ftp://x", ""]), from_=R.choice(TIMES[:6] * 8 + TIMES[6:]), until=R.choice([None] * 25 + TIMES[6:]), answers=txt, status=R.choice([200] * 40 + [500, 201, 429]))
wh = json.loads(next((FX / "webhooks").glob("*.json")).read_text())
def webhook():
    c = R.choice([c for c in wh["cases"] if isinstance(c.get("body"), str)]); h, b, now, sec = dict(c["headers"]), c["body"], c["now"], list(c["secrets"])
    x = R.random()
    if x < .5 and b:
        try: b = json.dumps(mutate(json.loads(b)), ensure_ascii=R.random() < .5)
        except Exception: pass
    elif x < .6: b = tweak(b) if isinstance(tweak(b), str) else b
    if not isinstance(b, str): b = json.dumps(b)
    if R.random() < .2: h = mutate(h, 1) if h else h
    if R.random() < .15 and "webhook-timestamp" in h: h["webhook-timestamp"] = R.choice([str(now), "0" + str(now), str(now) + ".0", "+" + str(now), " " + str(now), str(now - 300), str(now - 301), str(now + 300), str(now + 301), "\uff11", "9" * 12, "9" * 13])
    if R.random() < .75 and sec:
        try:
            key = base64.b64decode(sec[0].removeprefix("whsec_")); hid, t = h.get("webhook-id"), h.get("webhook-timestamp")
            s = "v1," + base64.b64encode(hmac.new(key, f"{hid}.{t}.".encode("utf-8", "replace") + b.encode("utf-8", "replace"), hashlib.sha256).digest()).decode()
            h["webhook-signature"] = R.choice([s] * 8 + ["v1,AAAA " + s, s + " v2,x", s.replace("v1,", "v1a,"), s + "=", s.rstrip("="), s + "\n", " " + s, s.replace(" ", ""), s.replace("v1,", "v1,,")])
        except Exception: pass
    if R.random() < .08: h = {R.choice([str.upper, str.title])(k): v for k, v in h.items()}
    if R.random() < .04: sec = mutate(sec, 1)
    put("webhook", c["name"], headers=h, body=b, now=now, secrets=sec)
while len(OUT) < n:
    try: (onchain if R.random() < .7 else webhook)()
    except (ValueError, IndexError): pass
with open(sys.argv[3], "w") as fh:
    for o in OUT: fh.write(json.dumps(o) + "\n")
