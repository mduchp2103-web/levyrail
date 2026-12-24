#!/usr/bin/env bash
# Adds answers whose chains use the curve and hash pairs a production time stamping authority is likely to use:
#   P-256 / ecdsa-with-SHA256, P-384 / ecdsa-with-SHA384 and P-521 / ecdsa-with-SHA512.
# Run from anywhere:  bash packages/rfc3161/test/vectors/generate-curves.sh
# Like generate.sh it makes throw-away keys in a temporary directory (deleted on exit) and keeps only public data:
# curves-<name>.tsr (the answer, carrying the chain below the root), curves-<name>-root.crt (the anchor) and curves.json.
# The request is the one of generate.sh (same root and nonce). Nothing here has legal value.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root_dir="$(cd "$here/../../../.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
cd "$work"
(cd "$root_dir" && node_modules/.bin/tsx "$here/make-request.ts" "$work/q.tsq")
cat > ca.cnf <<'CNF'
[ ca ]
default_ca = ca_default
[ ca_default ]
dir = .
database = ./index.txt
new_certs_dir = .
serial = ./cserial
default_md = sha256
policy = pol
unique_subject = no
[ pol ]
commonName = supplied
[ v3_root ]
basicConstraints = critical,CA:TRUE
keyUsage = critical,keyCertSign,cRLSign
subjectKeyIdentifier = hash
[ v3_ca ]
basicConstraints = critical,CA:TRUE,pathlen:0
keyUsage = critical,keyCertSign,cRLSign
subjectKeyIdentifier = hash
[ v3_unit ]
basicConstraints = CA:FALSE
keyUsage = critical, digitalSignature
extendedKeyUsage = critical, timeStamping
subjectKeyIdentifier = hash
CNF
cat > ts.cnf <<'CNF'
[ tsa ]
default_tsa = tsa_config
[ tsa_config ]
dir = .
serial = ./serial
crypto_device = builtin
signer_cert = ./unit.crt
certs = ./ca.crt
signer_key = ./unit.key
signer_digest = sha256
default_policy = 1.3.6.1.4.1.99999.1
other_policies = 1.3.6.1.4.1.99999.2
digests = sha256
accuracy = secs:1
ordering = no
tsa_name = yes
ess_cert_id_chain = no
ess_cert_id_alg = sha256
CNF
start=20200101000000Z; end=21001231235959Z
# issue NAME SUBJECT_CN KEYFILE CSR_KEY ISSUER_CRT ISSUER_KEY SECTION HASH: one certificate, signed by the issuer with HASH
issue() {
  local name="$1" cn="$2" key="$3" issuer_crt="$4" issuer_key="$5" section="$6" md="$7"
  openssl req -new -key "$key" -subj "/O=Levyrail test/CN=$cn (no legal value)" -out "$name.csr"
  if [ "$section" = v3_root ]; then
    openssl req -x509 -new -key "$key" -subj "/O=Levyrail test/CN=$cn (no legal value)" -"$md" -days 36500 \
      -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign" \
      -addext "subjectKeyIdentifier=hash" -out "$name.crt"
  else
    openssl ca -batch -config ca.cnf -cert "$issuer_crt" -keyfile "$issuer_key" -in "$name.csr" -out "$name.crt" \
      -md "$md" -extensions "$section" -startdate "$start" -enddate "$end" -notext 2>/dev/null
  fi
}
: > index.txt; echo 1000 > cserial; echo 01 > serial
# one chain: root (rcurve, rhash) -> issuing CA (ccurve, chash) -> unit (ucurve, uhash); the unit's answer is signed with uhash
chain() {
  local label="$1" rcurve="$2" rhash="$3" ccurve="$4" chash="$5" ucurve="$6" uhash="$7"
  openssl ecparam -name "$rcurve" -genkey -noout -out root.key
  openssl ecparam -name "$ccurve" -genkey -noout -out ca.key
  openssl ecparam -name "$ucurve" -genkey -noout -out unit.key
  issue root "Test root $label" root.key "" "" v3_root "$rhash"
  cp root.crt "$here/curves-$label-root.crt"
  issue ca "Test issuing CA $label" ca.key root.crt root.key v3_ca "$rhash"
  issue unit "Test unit $label" unit.key ca.crt ca.key v3_unit "$chash"
  sed "s#^signer_digest = .*#signer_digest = $uhash#" ts.cnf > "ts-$label.cnf"
  openssl ts -reply -config "ts-$label.cnf" -section tsa_config -queryfile q.tsq -chain ca.crt -out "$here/curves-$label.tsr" 2>/dev/null
  printf '%s: root %s/%s, CA %s/%s, unit %s/%s\n' "$label" "$rcurve" "$rhash" "$ccurve" "$chash" "$ucurve" "$uhash"
}
# the chain of the Estonian authority as its audit documents describe it: ECDSA roots up to P-521 with SHA-384 or SHA-512 above a P-256 unit with SHA-256
chain sk-like secp521r1 sha512 secp384r1 sha384 prime256v1 sha256
chain p384 secp384r1 sha384 secp384r1 sha384 secp384r1 sha384
chain p521 secp521r1 sha512 secp521r1 sha512 secp521r1 sha512
gen_time="$(openssl ts -reply -in "$here/curves-sk-like.tsr" -text 2>/dev/null | sed -n 's/^Time stamp: //p')"
iso="$(date -u -d "$gen_time" +%Y-%m-%dT%H:%M:%SZ)"
printf '{\n  "gen_time": "%s"\n}\n' "$iso" > "$here/curves.json"
echo "wrote curves-*.tsr curves-*-root.crt curves.json (gen_time $iso)"
