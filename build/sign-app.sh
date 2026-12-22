#!/bin/sh
# Signs the app bundle with the stable local identity (see create-signing-identity.sh).
# Without that identity it falls back to an ad-hoc signature and says so: such builds ask for the
# keychain password again after every rebuild.
set -eu

APP="$1"
NAME="Wayterm Local Signing"
KEYCHAIN="$HOME/Library/Keychains/login.keychain-db"

# Sign by SHA-1 so a second certificate with the same name cannot make the choice ambiguous.
IDENTITY=$(security find-certificate -c "$NAME" -Z "$KEYCHAIN" 2>/dev/null | awk '/^SHA-1 hash:/ { print $3; exit }')

if [ -n "$IDENTITY" ]; then
  codesign --force --deep --keychain "$KEYCHAIN" --sign "$IDENTITY" "$APP"
else
  echo "Warnung: Signatur-Identität \"$NAME\" fehlt, signiere ad hoc." >&2
  echo "Ad-hoc-Builds fragen nach jedem Neubau wieder nach dem Schlüsselbund-Passwort." >&2
  echo "Einmalig einrichten: npm run signing:setup" >&2
  codesign --force --deep --sign - "$APP"
fi
