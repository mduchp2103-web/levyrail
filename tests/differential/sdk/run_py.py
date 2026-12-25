import base64, dataclasses, json, sys
import levyrail as L
def norm(x):
    if dataclasses.is_dataclass(x): x = {f.name: getattr(x, f.name) for f in dataclasses.fields(x)}
    if isinstance(x, dict): return {k: norm(v) for k, v in x.items()}
    if isinstance(x, (list, tuple)): return [norm(v) for v in x]
    return x
def one(c):
    f = c["fn"]
    if f == "receipt": return L.verify_receipt(c["jws"], c["jwks"], expected_issuer=c["iss"])
    if f == "verification": return L.verify_verification_receipt(c["jws"], c["jwks"], expected_issuer=c["iss"], expected_verification_id=c["want"])
    if f == "confirmation": return L.verify_confirmation(c["jws"], c["jwks"], expected_issuer=c["iss"], expected_confirmation_id=c["want"])
    if f == "anchor": return L.verify_anchor_proof(c["jws"], c["anchor"], kind=c["kind"])
    if f == "webhook": return L.verify_webhook(c["headers"], c["body"], c["secrets"], now=c["now"])
    if f == "onchain":
        def post(url, body, timeout):
            q = json.loads(body); m = q["method"]
            if m == "eth_getBlockByNumber" and q["params"][0] == "finalized": m = "finalized"
            return c["status"], c["answers"][m].replace("@ID@", str(q["id"])).encode("utf-8", "replace")
        return L.check_anchor_on_chain(c["anchor"], c["entry"], rpc_url=c["url"], expected_anchor_address=c["addr"], from_=c["from_"], until=c["until"], post=post)
    if f == "signatures":
        a = L.verify_receipt_anchors(c["receipt"], c["jwks"], expected_issuer=c["iss"])
        return {"v": L.verify_receipt_signatures(c["receipt"], c["jwks"], expected_issuer=c["iss"], anchors=a), "a": a}
    return L.verify_evidence_pack_proofs(base64.b64decode(c["pack"]), c["jwks"], expected_issuer=c["iss"], expected_kind=c["kind"], expected_receipt_id=c["want"])
for line in open(sys.argv[1]):
    c = json.loads(line)
    try: r = norm(one(c))
    except Exception as e: r = {"THREW": type(e).__name__ + ": " + str(e)[:200]}
    print(json.dumps({"id": c["id"], "r": r}))
