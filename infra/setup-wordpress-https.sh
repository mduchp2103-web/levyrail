#!/bin/sh
set -eu

cd "$(dirname "$0")"
umask 077
mkdir .https
trap 'rm -f .https/ca-key.pem .https/ca.srl .https/request.pem .https/extensions.cnf' EXIT

openssl req -x509 -newkey rsa:2048 -nodes -days 30 \
  -subj '/CN=Levyrail local development CA' \
  -addext 'basicConstraints=critical,CA:TRUE,pathlen:0' \
  -addext 'keyUsage=critical,keyCertSign,cRLSign' \
  -keyout .https/ca-key.pem -out .https/ca.pem
openssl req -new -newkey rsa:2048 -nodes \
  -subj '/CN=wp-a.localhost' \
  -keyout .https/server-key.pem -out .https/request.pem
cat > .https/extensions.cnf <<'CERT'
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=DNS:wp-a.localhost,DNS:wp-b.localhost
CERT
openssl x509 -req -days 30 -sha256 \
  -in .https/request.pem -CA .https/ca.pem -CAkey .https/ca-key.pem -CAcreateserial \
  -extfile .https/extensions.cnf -out .https/server.pem
