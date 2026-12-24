#!/usr/bin/env bash
# Regenerates the test vectors of this package with OpenSSL. Run from anywhere:
#   bash packages/rfc3161/test/vectors/generate.sh
# It makes a throw-away test CA and time stamping unit in a temporary directory (the keys never
# leave it and are deleted), asks that unit for two answers to a request built by this package, and
# keeps only public data: ca.crt, tsa.crt, granted.tsr, granted-ess-chain.tsr and vectors.json. Nothing here has legal value.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root_dir="$(cd "$here/../../../.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
cd "$work"
cat > ts.cnf <<'CNF'
[ tsa ]
default_tsa = tsa_config
[ tsa_config ]
dir = .
serial = ./serial
crypto_device = builtin
signer_cert = ./tsa.crt
certs = ./ca.crt
signer_key = ./tsa.key
signer_digest = sha256
default_policy = 1.3.6.1.4.1.99999.1
other_policies = 1.3.6.1.4.1.99999.2
digests = sha256
accuracy = secs:1
ordering = no
tsa_name = yes
ess_cert_id_chain = no
ess_cert_id_alg = sha256
[ ext_tsa ]
basicConstraints = CA:FALSE
keyUsage = critical, digitalSignature
extendedKeyUsage = critical, timeStamping
subjectKeyIdentifier = hash
CNF
echo 01 > serial
openssl ecparam -name prime256v1 -genkey -noout -out ca.key
openssl req -new -x509 -key ca.key -sha256 -days 36500 \
  -subj "/O=Levyrail test/CN=Test TSA root CA (no legal value)" \
  -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign" -out ca.crt
openssl ecparam -name prime256v1 -genkey -noout -out tsa.key
openssl req -new -key tsa.key -subj "/O=Levyrail test/CN=Test time stamping unit (no legal value)" -out tsa.csr
openssl x509 -req -in tsa.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 36500 -sha256 \
  -extfile ts.cnf -extensions ext_tsa -out tsa.crt 2>/dev/null
# the request is built by this package, with the root 00..1f and the nonce 1122334455667788
(cd "$root_dir" && node_modules/.bin/tsx "$here/make-request.ts" "$work/q.tsq")
openssl ts -reply -config ts.cnf -section tsa_config -queryfile q.tsq -out granted.tsr 2>/dev/null
# a second answer whose signingCertificate attribute carries issuerSerial (ess_cert_id_chain), the
# deepest legal nesting a real authority sends; it needs the chain of the unit
sed 's/^ess_cert_id_chain = no/ess_cert_id_chain = yes/' ts.cnf > ts-chain.cnf
openssl ts -reply -config ts-chain.cnf -section tsa_config -queryfile q.tsq -chain ca.crt -out granted-ess-chain.tsr 2>/dev/null
gen_time="$(openssl ts -reply -in granted.tsr -text 2>/dev/null | sed -n 's/^Time stamp: //p')"
iso="$(date -u -d "$gen_time" +%Y-%m-%dT%H:%M:%SZ)"
cp ca.crt tsa.crt granted.tsr granted-ess-chain.tsr "$here/"
printf '{\n  "root_hex": "%s",\n  "nonce_hex": "1122334455667788",\n  "policy_oid": "1.3.6.1.4.1.99999.1",\n  "other_policy_oid": "1.3.6.1.4.1.99999.2",\n  "gen_time": "%s"\n}\n' \
  "$(for i in $(seq 0 31); do printf '%02x' "$i"; done)" "$iso" > "$here/vectors.json"
echo "wrote ca.crt tsa.crt granted.tsr granted-ess-chain.tsr vectors.json (gen_time $iso)"
