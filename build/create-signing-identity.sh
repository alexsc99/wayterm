#!/bin/sh
# Creates the local code-signing identity "Wayterm Local Signing" in the login keychain (once).
#
# Why: an ad-hoc signature identifies the app by the hash of its code, which changes with every build.
# macOS then treats each build as a different app and asks for the keychain password again before
# Wayterm may read its "putty-plus Safe Storage" key. With a stable certificate the app is identified
# by that certificate, so "Always Allow" survives rebuilds and updates.
#
# The certificate is self-signed and not trusted system-wide; that is not needed for the keychain check.
# The private key is imported as non-extractable and usable without prompt only by /usr/bin/codesign.
set -eu

NAME="Wayterm Local Signing"
KEYCHAIN="$HOME/Library/Keychains/login.keychain-db"

if security find-certificate -c "$NAME" "$KEYCHAIN" >/dev/null 2>&1; then
  echo "Signatur-Identität \"$NAME\" ist bereits vorhanden."
  exit 0
fi

umask 077
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

cat > "$WORK/cert.cnf" <<EOF
[req]
distinguished_name = dn
x509_extensions = ext
prompt = no
[dn]
CN = $NAME
[ext]
basicConstraints = critical,CA:false
keyUsage = critical,digitalSignature
extendedKeyUsage = critical,codeSigning
EOF

# macOS' own LibreSSL writes PKCS#12 files that the Security framework can import.
P12_PASS=$(/usr/bin/openssl rand -hex 16)
/usr/bin/openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
  -keyout "$WORK/key.pem" -out "$WORK/cert.pem" -config "$WORK/cert.cnf" 2>/dev/null
/usr/bin/openssl pkcs12 -export -inkey "$WORK/key.pem" -in "$WORK/cert.pem" \
  -out "$WORK/identity.p12" -passout "pass:$P12_PASS" -name "$NAME"
security import "$WORK/identity.p12" -k "$KEYCHAIN" -P "$P12_PASS" -x -T /usr/bin/codesign >/dev/null

echo "Signatur-Identität \"$NAME\" im Anmelde-Schlüsselbund angelegt."
