# swift-nio-ssh für Wayterm

Kopie von [apple/swift-nio-ssh](https://github.com/apple/swift-nio-ssh) 0.15.5 (Apache 2.0, `LICENSE.txt`), nur das Modul `NIOSSH` ohne Tests und Beispiele.

## Warum eine Kopie

Dem Original fehlen zwei Dinge, die Wayterm braucht. Von außen nachrüsten lassen sie sich nicht, weil Schlüsseltypen und Anmeldeverfahren dort nicht erweiterbar sind.

- **RSA-Schlüssel** für Anmeldung und Host-Keys: nur `rsa-sha2-256` und `rsa-sha2-512`, 1024 bis 16384 Bit, über Apples Security-Framework. SHA-1 (`ssh-rsa` als Signaturverfahren) ist absichtlich nicht dabei.
- **`keyboard-interactive`** (RFC 4256): So fragen viele Server mit PAM das Passwort ab. Höchstens 16 Fragen pro Runde und 8 Runden pro Versuch.

## Geänderte Dateien

Neu: `Keys And Signatures/NIOSSHRSA.swift`. Geändert, jeweils unter `Sources/NIOSSH`:

- `Keys And Signatures/`: `NIOSSHPrivateKey`, `NIOSSHPublicKey`, `NIOSSHSignature`, `NIOSSHCertifiedPublicKey`
- `Key Exchange/SSHKeyExchangeStateMachine`
- `User Authentication/`: `UserAuthSignablePayload`, `UserAuthenticationMethod`, `UserAuthenticationStateMachine`
- `Connection State Machine/`: `SSHConnectionStateMachine`, `Operations/AcceptsUserAuthMessages`
- `SSHMessages`

`Package.swift` ist neu geschrieben und enthält nur dieses eine Modul.

## Aktualisieren

Sicherheitskorrekturen kommen nicht von selbst an. Bei einer neuen Version des Originals:

1. Original in alter und neuer Version auschecken und `Sources/NIOSSH` der alten Version mit dieser Kopie vergleichen (`diff -ru`). Das ergibt den Patch.
2. `Sources/NIOSSH` durch die neue Version ersetzen, Patch anwenden, Versionsnummer hier und in `Package.swift` ändern.
3. In `ios/WaytermKit` `swift test` ausführen. Die Tests melden sich mit allen Schlüsseltypen an einem echten OpenSSH-Server an.
