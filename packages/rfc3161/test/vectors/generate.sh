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
  local name="$1" ext="$2" start="$3" end="$4" key="${5:-ec}" ku="${6:-critical, digitalSignature}"
  if [ "$key" = rsa ]; then openssl genrsa -out "$name.key" 2048 2>/dev/null
  elif [ "$key" = rsa1024 ]; then openssl genrsa -out "$name.key" 1024 2>/dev/null
  else cp tsa.key "$name.key"; fi
  openssl req -new -key "$name.key" -subj "/O=Levyrail test/CN=Test unit $name (no legal value)" -out "$name.csr"
  { printf '[ v3_unit ]\nbasicConstraints = CA:FALSE\nkeyUsage = %s\nsubjectKeyIdentifier = hash\n' "$ku"; printf '%s\n' "$ext"; } > "$name.ext"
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
# a unit with an unknown critical extension, and one whose key usage is not for signing
make_unit crit-unknown $'extendedKeyUsage = critical, timeStamping\n1.3.6.1.4.1.99999.9 = critical,ASN1:NULL' $good_start $good_end
make_unit ku-wrong "extendedKeyUsage = critical, timeStamping" $good_start $good_end ec "critical, keyEncipherment"
reply_with crit-unknown
# an attacker's own unit: a self-signed certificate with a critical timeStamping EKU, answering with its own key
openssl ecparam -name prime256v1 -genkey -noout -out attacker.key
openssl req -new -x509 -key attacker.key -sha256 -days 36500 -subj "/O=Levyrail test/CN=Attacker unit (no legal value)" \
  -addext "basicConstraints=critical,CA:FALSE" -addext "keyUsage=critical,digitalSignature" \
  -addext "extendedKeyUsage=critical,timeStamping" -out attacker.crt
cp attacker.crt tsa-attacker.crt; cp attacker.key tsa-attacker.key
reply_with tsa-attacker certs=./attacker.crt
# two CAs that certify each other (a loop), and a unit under one of them
openssl ecparam -name prime256v1 -genkey -noout -out xa.key
openssl ecparam -name prime256v1 -genkey -noout -out xb.key
printf 'basicConstraints = critical,CA:TRUE\nkeyUsage = critical,keyCertSign,cRLSign\nsubjectKeyIdentifier = hash\n' > xca.ext
for side in a b; do
  openssl req -new -x509 -key x$side.key -sha256 -days 36500 -subj "/O=Levyrail test/CN=Crossed CA $side (no legal value)" \
    -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign" -out x$side-stub.crt
  openssl req -new -key x$side.key -subj "/O=Levyrail test/CN=Crossed CA $side (no legal value)" -out x$side.csr
done
openssl x509 -req -in xa.csr -CA xb-stub.crt -CAkey xb.key -CAcreateserial -days 36500 -sha256 -extfile xca.ext -out xa-by-b.crt 2>/dev/null
openssl x509 -req -in xb.csr -CA xa-stub.crt -CAkey xa.key -CAcreateserial -days 36500 -sha256 -extfile xca.ext -out xb-by-a.crt 2>/dev/null
openssl x509 -req -in tsa.csr -CA xa-stub.crt -CAkey xa.key -CAcreateserial -days 36500 -sha256 -extfile unit.ext -out tsa-cross.crt 2>/dev/null
cp tsa.key tsa-cross.key
cat xa-by-b.crt xb-by-a.crt > chain-cross.pem
sed "s#^signer_cert = .*#signer_cert = ./tsa-cross.crt#; s#^signer_key = .*#signer_key = ./tsa-cross.key#" ts.cnf > ts-cross.cnf
openssl ts -reply -config ts-cross.cnf -section tsa_config -queryfile q.tsq -chain chain-cross.pem -out crossed.tsr 2>/dev/null
# root -> a CA with pathlen 0 -> another CA -> unit: one CA too many below the first
printf 'basicConstraints = critical,CA:TRUE,pathlen:0\nkeyUsage = critical,keyCertSign\nsubjectKeyIdentifier = hash\n' > p0.ext
printf 'basicConstraints = critical,CA:TRUE\nkeyUsage = critical,keyCertSign\nsubjectKeyIdentifier = hash\n' > sub.ext
for name in p0 sub; do
  openssl ecparam -name prime256v1 -genkey -noout -out $name.key
  openssl req -new -key $name.key -subj "/O=Levyrail test/CN=Path CA $name (no legal value)" -out $name.csr
done
openssl x509 -req -in p0.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 36500 -sha256 -extfile p0.ext -out p0.crt 2>/dev/null
openssl x509 -req -in sub.csr -CA p0.crt -CAkey p0.key -CAcreateserial -days 36500 -sha256 -extfile sub.ext -out sub.crt 2>/dev/null
openssl x509 -req -in tsa.csr -CA sub.crt -CAkey sub.key -CAcreateserial -days 36500 -sha256 -extfile unit.ext -out tsa-path.crt 2>/dev/null
cp tsa.key tsa-path.key
cat sub.crt p0.crt > chain-path.pem
sed "s#^signer_cert = .*#signer_cert = ./tsa-path.crt#; s#^signer_key = .*#signer_key = ./tsa-path.key#" ts.cnf > ts-path.cnf
openssl ts -reply -config ts-path.cnf -section tsa_config -queryfile q.tsq -chain chain-path.pem -out too-long-path.tsr 2>/dev/null
# tokens signed with `openssl cms -cades` over the TSTInfo of granted.tsr, by units OpenSSL's own `ts -reply`
# refuses to sign with (their extended key usage is wrong); the answer's status is added by the tests
openssl ts -reply -in granted.tsr -token_out -out granted.token 2>/dev/null
openssl cms -verify -noverify -inform DER -in granted.token -binary -out granted.tstinfo 2>/dev/null
cms_with() {
  local name="$1" cert="$2" key="$3"
  openssl cms -sign -cades -binary -in granted.tstinfo -signer "$cert" -inkey "$key" -md sha256 \
    -econtent_type 1.2.840.113549.1.9.16.1.4 -certfile ca.crt -nosmimecap -nodetach -outform DER -out "$name.cms"
}
cms_with cades-good tsa.crt tsa.key
for unit in eku-noncritical eku-extra eku-missing eku-wrong; do cms_with "cades-$unit" "$unit.crt" "$unit.key"; done
# self-signed certificates with these subjects, to test the RFC 4514 text of the signer's name
make_subject() {
  local name="$1" subj="$2"
  openssl ecparam -name prime256v1 -genkey -noout -out "subject-$name.key"
  openssl req -new -x509 -key "subject-$name.key" -sha256 -days 36500 -utf8 -multivalue-rdn -subj "$subj" -out "subject-$name.crt"
}
make_subject multi '/O=T+CN=Multi/CN=z'
make_subject orgid '/C=PL/serialNumber=123/organizationIdentifier=VATPL-1/CN=TSA'
make_subject unicode '/O=Tên đẹp, a\+b/CN=#x'
make_subject long "/O=$(printf 'a%.0s' $(seq 64))/OU=$(printf 'b%.0s' $(seq 64))/OU=$(printf 'c%.0s' $(seq 64))/CN=$(printf 'd%.0s' $(seq 60))"
# a unit under ca.crt whose certificate is valid at genTime but not at the clock of the check (gen + 2 minutes)
soon_end=$(date -u -d '+2 minutes' +%Y%m%d%H%M%SZ); soon_start=$(date -u -d '-1 hour' +%Y%m%d%H%M%SZ)
make_unit short-lived "extendedKeyUsage = critical, timeStamping" $soon_start $soon_end
reply_with short-lived
# a weak unit key, and a unit certificate signed with SHA-1 by the root
make_unit rsa1024 "extendedKeyUsage = critical, timeStamping" $good_start $good_end rsa1024
reply_with rsa1024
openssl x509 -req -in tsa.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 36500 -sha1 -extfile unit.ext -out unit-sha1.crt 2>/dev/null
cp tsa.key unit-sha1.key; reply_with unit-sha1
# an unit whose subject is longer than 256 characters
openssl req -new -key tsa.key -subj "/O=$(printf 'a%.0s' $(seq 64))/OU=$(printf 'b%.0s' $(seq 64))/OU=$(printf 'c%.0s' $(seq 64))/CN=$(printf 'd%.0s' $(seq 60))" -out longsubj.csr
openssl x509 -req -in longsubj.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 36500 -sha256 -extfile unit.ext -out unit-longsubj.crt 2>/dev/null
cp tsa.key unit-longsubj.key; reply_with unit-longsubj
# a unit under an issuing CA that has a defect, one answer for each defect (the answer carries the CA)
bad_ca() {
  local name="$1" ext="$2" start="${3:-$good_start}" end="${4:-$good_end}" keytype="${5:-ec}"
  if [ "$keytype" = rsa1024 ]; then openssl genrsa -out "$name.key" 1024 2>/dev/null; else openssl ecparam -name prime256v1 -genkey -noout -out "$name.key"; fi
  openssl req -new -key "$name.key" -subj "/O=Levyrail test/CN=Defective CA $name (no legal value)" -out "$name.csr"
  { printf '[ v3_ca ]\nsubjectKeyIdentifier = hash\n'; printf '%s\n' "$ext"; } > "$name.ext"
  openssl ca -batch -config ca-db.cnf -cert ca.crt -keyfile ca.key -in "$name.csr" -out "$name.crt" \
    -extfile "$name.ext" -extensions v3_ca -startdate "$start" -enddate "$end" -notext 2>/dev/null
  openssl x509 -req -in tsa.csr -CA "$name.crt" -CAkey "$name.key" -CAcreateserial -days 36500 -sha256 -extfile unit.ext -out "tsa-$name.crt" 2>/dev/null
  cp tsa.key "tsa-$name.key"
  reply_with "tsa-$name" certs="./$name.crt"
}
bad_ca ca-expired $'basicConstraints = critical,CA:TRUE\nkeyUsage = critical,keyCertSign' 20200101000000Z 20200102000000Z
bad_ca ca-notca $'basicConstraints = critical,CA:FALSE\nkeyUsage = critical,keyCertSign'
bad_ca ca-nobasic 'keyUsage = critical,keyCertSign'
bad_ca ca-nokcs $'basicConstraints = critical,CA:TRUE\nkeyUsage = critical,digitalSignature'
bad_ca ca-critunk $'basicConstraints = critical,CA:TRUE\nkeyUsage = critical,keyCertSign\n1.3.6.1.4.1.99999.9 = critical,ASN1:NULL'
bad_ca ca-future $'basicConstraints = critical,CA:TRUE\nkeyUsage = critical,keyCertSign' 20990101000000Z 21001231235959Z
bad_ca ca-rsa1024 $'basicConstraints = critical,CA:TRUE\nkeyUsage = critical,keyCertSign' $good_start $good_end rsa1024
# a CA that is valid at genTime and out of date two minutes later (the clock of the check is later still)
bad_ca ca-short $'basicConstraints = critical,CA:TRUE\nkeyUsage = critical,keyCertSign' $soon_start $soon_end
# an issuing CA signed with SHA-1 by the root
openssl ecparam -name prime256v1 -genkey -noout -out ca-sha1.key
openssl req -new -key ca-sha1.key -subj "/O=Levyrail test/CN=SHA-1 CA (no legal value)" -out ca-sha1.csr
openssl x509 -req -in ca-sha1.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 36500 -sha1 -extfile int.ext -out ca-sha1.crt 2>/dev/null
openssl x509 -req -in tsa.csr -CA ca-sha1.crt -CAkey ca-sha1.key -CAcreateserial -days 36500 -sha256 -extfile unit.ext -out tsa-ca-sha1.crt 2>/dev/null
cp tsa.key tsa-ca-sha1.key; reply_with tsa-ca-sha1 certs=./ca-sha1.crt
# an issuing CA with nameConstraints (not applied by this module, so refused), one whose extended key usage is serverAuth only,
# and one whose extended key usage allows time stamping (accepted)
bad_ca ca-nameconstr $'basicConstraints = critical,CA:TRUE\nkeyUsage = critical,keyCertSign\nnameConstraints = permitted;DNS:example.invalid'
bad_ca ca-eku-server $'basicConstraints = critical,CA:TRUE\nkeyUsage = critical,keyCertSign\nextendedKeyUsage = serverAuth'
bad_ca ca-eku-ts $'basicConstraints = critical,CA:TRUE\nkeyUsage = critical,keyCertSign\nextendedKeyUsage = timeStamping'
# anchors that hold the key of ca.crt (dated before the answers): one under another name, one with the
# same name and an unknown critical extension
same_key_root() {
  local name="$1" subj="$2" ext="$3"
  sed 's/^policy = pol/policy = pol_o/' ca-db.cnf > ca-db-o.cnf
  printf '[ pol_o ]\norganizationName = optional\ncommonName = supplied\n' >> ca-db-o.cnf
  openssl req -new -key ca.key -subj "$subj" -out "$name.csr"
  { printf '[ v3_root ]\nbasicConstraints = critical,CA:TRUE\nkeyUsage = critical,keyCertSign\nsubjectKeyIdentifier = hash\n'; printf '%s\n' "$ext"; } > "$name.ext"
  openssl ca -batch -selfsign -config ca-db-o.cnf -keyfile ca.key -in "$name.csr" -out "$name.crt" \
    -extfile "$name.ext" -extensions v3_root -startdate "$good_start" -enddate "$good_end" -notext 2>/dev/null
}
same_key_root ca-renamed "/O=Levyrail test/CN=Renamed root (no legal value)" ""
same_key_root ca-critanchor "/O=Levyrail test/CN=Test TSA root CA (no legal value)" "1.3.6.1.4.1.99999.9 = critical,ASN1:NULL"
# a renewed unit certificate: the same key and key identifier, another serial number
openssl x509 -req -in tsa.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 36500 -sha256 -extfile unit.ext -out tsa-renewed.crt 2>/dev/null
# a brainpool root and a unit under it (a curve outside the accepted ones)
openssl ecparam -name brainpoolP256r1 -genkey -noout -out bp.key
openssl req -new -x509 -key bp.key -sha256 -days 36500 -subj "/O=Levyrail test/CN=Brainpool root (no legal value)" \
  -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign" -out bp-root.crt
openssl x509 -req -in tsa.csr -CA bp-root.crt -CAkey bp.key -CAcreateserial -days 36500 -sha256 -extfile unit.ext -out tsa-bp.crt 2>/dev/null
cp tsa.key tsa-bp.key; reply_with tsa-bp
# an expired anchor: a self-signed root that is out of date, with a unit under it
openssl ecparam -name prime256v1 -genkey -noout -out oldroot.key
printf 'basicConstraints = critical,CA:TRUE\nkeyUsage = critical,keyCertSign\nsubjectKeyIdentifier = hash\n' > oldroot.ext
openssl req -new -key oldroot.key -subj "/O=Levyrail test/CN=Old root (no legal value)" -out oldroot.csr
openssl ca -batch -selfsign -config ca-db.cnf -keyfile oldroot.key -in oldroot.csr -out oldroot.crt -extfile oldroot.ext -extensions default \
  -startdate 20200101000000Z -enddate 20200102000000Z -notext 2>/dev/null || openssl ca -batch -selfsign -config ca-db.cnf -keyfile oldroot.key -in oldroot.csr -out oldroot.crt \
  -extfile <(printf '[ x ]\nbasicConstraints = critical,CA:TRUE\nkeyUsage = critical,keyCertSign\n') -extensions x -startdate 20200101000000Z -enddate 20200102000000Z -notext 2>/dev/null
openssl x509 -req -in tsa.csr -CA oldroot.crt -CAkey oldroot.key -CAcreateserial -days 36500 -sha256 -extfile unit.ext -out tsa-oldroot.crt 2>/dev/null
cp tsa.key tsa-oldroot.key; reply_with tsa-oldroot certs=./oldroot.crt
# a dense mesh: 6 CAs, each certified by each of the others, and a unit under the first; the root is not in it
mesh=6
for i in $(seq 1 $mesh); do
  openssl ecparam -name prime256v1 -genkey -noout -out mesh$i.key
  openssl req -new -key mesh$i.key -subj "/CN=Mesh CA $i" -out mesh$i.csr
  openssl req -new -x509 -key mesh$i.key -sha256 -days 36500 -subj "/CN=Mesh CA $i" -out mesh$i-self.crt
done
: > mesh.pem
for i in $(seq 1 $mesh); do for j in $(seq 1 $mesh); do
  [ $i = $j ] && continue
  openssl x509 -req -in mesh$i.csr -CA mesh$j-self.crt -CAkey mesh$j.key -CAcreateserial -days 36500 -sha256 -extfile xca.ext -out mesh$i-by-$j.crt 2>/dev/null
  cat mesh$i-by-$j.crt >> mesh.pem
done; done
openssl x509 -req -in tsa.csr -CA mesh1-self.crt -CAkey mesh1.key -CAcreateserial -days 36500 -sha256 -extfile unit.ext -out tsa-mesh.crt 2>/dev/null
cp tsa.key tsa-mesh.key
sed "s#^signer_cert = .*#signer_cert = ./tsa-mesh.crt#; s#^signer_key = .*#signer_key = ./tsa-mesh.key#" ts.cnf > ts-mesh.cnf
openssl ts -reply -config ts-mesh.cnf -section tsa_config -queryfile q.tsq -chain mesh.pem -out mesh.tsr 2>/dev/null
# an unrelated CA, to be used as the only trust anchor
openssl ecparam -name prime256v1 -genkey -noout -out other.key
openssl req -new -x509 -key other.key -sha256 -days 36500 -subj "/O=Levyrail test/CN=Another root CA (no legal value)" \
  -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign" -out other-ca.crt
gen_time="$(openssl ts -reply -in granted.tsr -text 2>/dev/null | sed -n 's/^Time stamp: //p')"
iso="$(date -u -d "$gen_time" +%Y-%m-%dT%H:%M:%SZ)"
cp ca.crt tsa.crt int.crt other-ca.crt granted.tsr granted-ess-chain.tsr eku-noncritical.crt eku-extra.crt eku-missing.crt eku-wrong.crt expired.tsr notyet.tsr rsa.tsr tsa-sha1.tsr tsa-sha384.tsr tsa-ess1.tsr via-intermediate.tsr crit-unknown.tsr ku-wrong.crt tsa-attacker.tsr crossed.tsr too-long-path.tsr attacker.crt xa-by-b.crt xb-by-a.crt p0.crt sub.crt cades-good.cms cades-eku-noncritical.cms cades-eku-extra.cms cades-eku-missing.cms cades-eku-wrong.cms subject-multi.crt subject-orgid.crt subject-unicode.crt subject-long.crt short-lived.crt short-lived.tsr rsa1024.tsr unit-sha1.tsr unit-longsubj.tsr tsa-ca-expired.tsr tsa-ca-notca.tsr tsa-ca-nobasic.tsr tsa-ca-nokcs.tsr tsa-ca-critunk.tsr tsa-ca-future.tsr tsa-ca-nameconstr.tsr tsa-ca-eku-server.tsr tsa-ca-eku-ts.tsr ca-renamed.crt ca-critanchor.crt tsa-renewed.crt tsa-bp.tsr bp-root.crt tsa-ca-rsa1024.tsr tsa-ca-short.tsr tsa-ca-sha1.tsr tsa-oldroot.tsr oldroot.crt mesh.tsr "$here/"
printf '{\n  "root_hex": "%s",\n  "nonce_hex": "1122334455667788",\n  "policy_oid": "1.3.6.1.4.1.99999.1",\n  "other_policy_oid": "1.3.6.1.4.1.99999.2",\n  "gen_time": "%s"\n}\n' \
  "$(for i in $(seq 0 31); do printf '%02x' "$i"; done)" "$iso" > "$here/vectors.json"
echo "wrote ca.crt tsa.crt granted.tsr granted-ess-chain.tsr vectors.json (gen_time $iso)"
