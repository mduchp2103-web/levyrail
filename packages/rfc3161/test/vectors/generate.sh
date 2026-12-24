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

# ---- more answers for checks 7 and 8: each from its own unit, all to the same request ----
cat > ca-db.cnf <<'CNF'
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
[ v3_tsa ]
basicConstraints = CA:FALSE
keyUsage = critical, digitalSignature
subjectKeyIdentifier = hash
CNF
: > index.txt; echo 1000 > cserial
# make_unit NAME EXTRA_EXT_LINES START END KEYSPEC: a TSA certificate under ca.crt with those extensions and dates
make_unit() {
  local name="$1" ext="$2" start="$3" end="$4" key="${5:-ec}"
  if [ "$key" = rsa ]; then openssl genrsa -out "$name.key" 2048 2>/dev/null; else cp tsa.key "$name.key"; fi
  openssl req -new -key "$name.key" -subj "/O=Levyrail test/CN=Test unit $name (no legal value)" -out "$name.csr"
  { printf '[ v3_unit ]\nbasicConstraints = CA:FALSE\nkeyUsage = critical, digitalSignature\nsubjectKeyIdentifier = hash\n'; printf '%s\n' "$ext"; } > "$name.ext"
  openssl ca -batch -config ca-db.cnf -cert ca.crt -keyfile ca.key -in "$name.csr" -out "$name.crt" \
    -extfile "$name.ext" -extensions v3_unit -startdate "$start" -enddate "$end" -notext 2>/dev/null
}
# reply_with NAME [OPTION=VALUE ...]: an answer from unit NAME (config keys overridden by the options)
reply_with() {
  local name="$1"; shift
  local cfg="ts-$name.cnf"
  sed "s#^signer_cert = .*#signer_cert = ./$name.crt#; s#^signer_key = .*#signer_key = ./$name.key#" ts.cnf > "$cfg"
  for override in "$@"; do
    local key="${override%%=*}"
    sed -i "s#^$key = .*#$key = ${override#*=}#" "$cfg"
  done
  openssl ts -reply -config "$cfg" -section tsa_config -queryfile q.tsq -out "$name.tsr" 2>/dev/null
}
good_start=20200101000000Z; good_end=21001231235959Z
make_unit eku-noncritical "extendedKeyUsage = timeStamping" $good_start $good_end
make_unit eku-extra "extendedKeyUsage = critical, timeStamping, clientAuth" $good_start $good_end
make_unit eku-missing "" $good_start $good_end
make_unit eku-wrong "extendedKeyUsage = critical, serverAuth" $good_start $good_end
make_unit expired "extendedKeyUsage = critical, timeStamping" 20200101000000Z 20200102000000Z
make_unit notyet "extendedKeyUsage = critical, timeStamping" 20990101000000Z 21001231235959Z
make_unit rsa "extendedKeyUsage = critical, timeStamping" $good_start $good_end rsa
# OpenSSL signs only with a critical timeStamping EKU, so the four bad-EKU units are kept as certificates only
for unit in expired notyet; do reply_with "$unit"; done
reply_with rsa
cp tsa.crt tsa-sha1.crt; cp tsa.key tsa-sha1.key; reply_with tsa-sha1 signer_digest=sha1
cp tsa.crt tsa-sha384.crt; cp tsa.key tsa-sha384.key; reply_with tsa-sha384 signer_digest=sha384
cp tsa.crt tsa-ess1.crt; cp tsa.key tsa-ess1.key; reply_with tsa-ess1 ess_cert_id_alg=sha1
# an intermediate CA between the root and the unit; the unit's answer carries the chain
openssl ecparam -name prime256v1 -genkey -noout -out int.key
openssl req -new -key int.key -subj "/O=Levyrail test/CN=Test TSA issuing CA (no legal value)" -out int.csr
printf 'basicConstraints = critical,CA:TRUE,pathlen:0\nkeyUsage = critical,keyCertSign,cRLSign\nsubjectKeyIdentifier = hash\n' > int.ext
openssl x509 -req -in int.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 36500 -sha256 -extfile int.ext -out int.crt 2>/dev/null
printf 'basicConstraints = CA:FALSE\nkeyUsage = critical, digitalSignature\nextendedKeyUsage = critical, timeStamping\nsubjectKeyIdentifier = hash\n' > unit.ext
openssl x509 -req -in tsa.csr -CA int.crt -CAkey int.key -CAcreateserial -days 36500 -sha256 -extfile unit.ext -out tsa-int.crt 2>/dev/null
cp tsa.key tsa-int.key
sed "s#^signer_cert = .*#signer_cert = ./tsa-int.crt#; s#^signer_key = .*#signer_key = ./tsa-int.key#" ts.cnf > ts-int.cnf
cat int.crt > chain-int.pem
openssl ts -reply -config ts-int.cnf -section tsa_config -queryfile q.tsq -chain chain-int.pem -out via-intermediate.tsr 2>/dev/null
# an unrelated CA, to be used as the only trust anchor
openssl ecparam -name prime256v1 -genkey -noout -out other.key
openssl req -new -x509 -key other.key -sha256 -days 36500 -subj "/O=Levyrail test/CN=Another root CA (no legal value)" \
  -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign" -out other-ca.crt
gen_time="$(openssl ts -reply -in granted.tsr -text 2>/dev/null | sed -n 's/^Time stamp: //p')"
iso="$(date -u -d "$gen_time" +%Y-%m-%dT%H:%M:%SZ)"
cp ca.crt tsa.crt int.crt other-ca.crt granted.tsr granted-ess-chain.tsr eku-noncritical.crt eku-extra.crt eku-missing.crt eku-wrong.crt expired.tsr notyet.tsr rsa.tsr tsa-sha1.tsr tsa-sha384.tsr tsa-ess1.tsr via-intermediate.tsr "$here/"
printf '{\n  "root_hex": "%s",\n  "nonce_hex": "1122334455667788",\n  "policy_oid": "1.3.6.1.4.1.99999.1",\n  "other_policy_oid": "1.3.6.1.4.1.99999.2",\n  "gen_time": "%s"\n}\n' \
  "$(for i in $(seq 0 31); do printf '%02x' "$i"; done)" "$iso" > "$here/vectors.json"
echo "wrote ca.crt tsa.crt granted.tsr granted-ess-chain.tsr vectors.json (gen_time $iso)"
