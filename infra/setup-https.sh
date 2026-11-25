#!/bin/sh
set -eu
cd "$(dirname "$0")"
umask 077
mkdir -p .seed
if ! mkdir .seed/https.lock 2>/dev/null; then
  printf '%s\n' 'HTTPS setup is already running (.seed/https.lock exists).' >&2
  exit 1
fi
tmp=
trap 'if [ -n "$tmp" ]; then rm -rf "$tmp"; fi; rmdir .seed/https.lock' EXIT
trap 'exit 1' HUP INT TERM
if [ -d .seed/https ]; then
  printf '%s\n' 'Using existing development CA at .seed/https/ca.crt'
  exit 0
fi

tmp=$(mktemp -d .seed/https.XXXXXX)
mkdir "$tmp/sites"
openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 3650 \
  -subj '/CN=Levyrail local development CA' \
  -addext 'basicConstraints=critical,CA:TRUE,pathlen:0' \
  -addext 'keyUsage=critical,keyCertSign,cRLSign' \
  -keyout "$tmp/ca.key" -out "$tmp/ca.crt"

for host in wp-a.localhost wp-b.localhost; do
  openssl req -new -newkey rsa:2048 -nodes -sha256 -subj "/CN=$host" \
    -keyout "$tmp/sites/$host.key" -out "$tmp/site.csr"
  printf '%s\n' 'basicConstraints=critical,CA:FALSE' \
    'keyUsage=critical,digitalSignature,keyEncipherment' 'extendedKeyUsage=serverAuth' \
    "subjectAltName=DNS:$host" > "$tmp/site.ext"
  openssl x509 -req -in "$tmp/site.csr" -CA "$tmp/ca.crt" -CAkey "$tmp/ca.key" \
    -CAcreateserial -days 365 -sha256 -extfile "$tmp/site.ext" -out "$tmp/sites/$host.crt"
done
rm "$tmp/site.csr" "$tmp/site.ext" "$tmp/ca.srl"
chmod 644 "$tmp/ca.crt"
mv "$tmp" .seed/https
printf '%s\n' 'Created development CA at .seed/https/ca.crt'
