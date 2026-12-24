# Wayterm für iPhone und iPad

SSH-Terminal und SFTP-Browser als native App (SwiftUI, ab iOS 17). Die Desktop-App ist mit Electron gebaut und läuft auf iOS nicht, deshalb ist dies ein eigenes Programm mit eigenem Datenbestand.

## Auf das iPhone bringen

Voraussetzung ist ein Mac mit Xcode.

1. `ios/Wayterm.xcodeproj` in Xcode öffnen. Beim ersten Mal fragt Xcode nach dem Plugin `SwiftTermBuildInfoPlugin`: Es gehört zur Terminal-Bibliothek SwiftTerm und schreibt nur deren Versionsangaben in eine Datei. Mit **Trust & Enable** bestätigen.
2. Links das Projekt **Wayterm** wählen, dann **Signing & Capabilities**, und unter **Team** die eigene Apple-ID auswählen (anmelden über **Xcode › Settings › Accounts**). Meldet Xcode, dass die Bundle-ID vergeben ist, `com.wayterm.ios` durch eine eigene ersetzen.
3. iPhone per Kabel anschließen und dem Mac vertrauen. Auf dem iPhone unter **Einstellungen › Datenschutz & Sicherheit › Entwicklermodus** den Entwicklermodus einschalten.
4. In Xcode oben das iPhone als Ziel wählen und mit ⌘R starten.
5. Verweigert das iPhone den Start: **Einstellungen › Allgemein › VPN & Geräteverwaltung**, dort dem eigenen Entwicklerzertifikat vertrauen.

Mit einer kostenlosen Apple-ID läuft die App 7 Tage, danach muss sie mit ⌘R neu installiert werden; die Daten bleiben erhalten. Mit einem bezahlten Entwicklerkonto gilt die Installation ein Jahr.

## Hosts und Schlüssel vom Mac übernehmen

- **Hosts:** `~/Library/Application Support/putty-plus/hosts.json` per AirDrop oder iCloud Drive in die Dateien-App legen, dann in Wayterm **Hosts › + › Hosts vom Mac importieren**. Passwörter sind nicht dabei: Sie sind mit dem Schlüsselbund des Macs verschlüsselt. Die App fragt beim Verbinden danach.
- **Schlüssel:** unter **Schlüssel › +** aus einer Datei laden, einfügen oder neu erzeugen. Importierte Hosts finden ihren Schlüssel über den Dateinamen (zum Beispiel `id_ed25519`), die Reihenfolge ist egal.

Einen privaten Schlüssel zu kopieren bedeutet, dass ein verlorenes iPhone auch den Mac-Schlüssel betrifft. Sicherer ist ein eigener Schlüssel: in der App erzeugen, den öffentlichen Teil auf dem Server in `~/.ssh/authorized_keys` eintragen.

## Was es kann und was nicht

Terminal in Tabs mit Farbschemata der Desktop-App, Tastenleiste über der Tastatur (esc, ctrl, alt, Tabulator, Pfeile, Sonderzeichen, F1–F12; seitlich wischen), Snippets mit Platzhaltern, Anmeldung mit Schlüssel, Passwort, Einmalcode und Bestätigung in einer App, Jump-Hosts, Prüfung der Host-Schlüssel, automatisches Wiederverbinden, Dateien ansehen, laden, hochladen, umbenennen und löschen.

Nicht enthalten sind lokale Shell, serielle Verbindungen, Port-Weiterleitungen, Agent-Weiterleitung, Split-Ansicht, Shell-Integration, SCP-Fallback und PuTTY-Schlüssel (PPK). Der Server muss AES-GCM und einen ECDH-Schlüsselaustausch anbieten; OpenSSH tut das seit vielen Jahren.

iOS hält Apps im Hintergrund nach kurzer Zeit an, dabei bricht die Verbindung ab. Wayterm verbindet sich beim Zurückkehren neu. Nur wenn du für die Anmeldung gebraucht wirst, etwa für einen Einmalcode oder die Bestätigung in einer App, wartet es auf **Neu verbinden**. Damit Programme auf dem Server weiterlaufen, `tmux` oder `screen` verwenden.

## Wo die Daten liegen

Passwörter und private Schlüssel stehen im Schlüsselbund des Geräts, nur bei entsperrtem Gerät lesbar und ohne iCloud-Abgleich. Hosts, bekannte Host-Schlüssel, Snippets und Einstellungen liegen als JSON im Datenbereich der App.

Ein Passwort, das du nur beim Verbinden eintippst, merkt sich der Tab im Arbeitsspeicher, bis du ihn schließt. So kann er sich ohne Rückfrage neu verbinden. Einmalcodes merkt sich Wayterm nie.

Ein unbekannter Host-Schlüssel wird einmal zur Bestätigung angezeigt. Hat sich ein bekannter Schlüssel geändert, bricht die Verbindung ab, bis der alte unter **Einstellungen › Bekannte Hosts** gelöscht ist.

## Aufbau

- `Wayterm/`: App-Start und Symbole. `render-icon.swift` erzeugt das App-Symbol aus `AppIcon.svg`.
- `WaytermKit/`: Swift-Paket mit fast dem ganzen Code: `WaytermCore` (SSH, SFTP, Schlüssel, Daten) und `WaytermUI` (Oberfläche).
- `Vendor/swift-nio-ssh/`: Apples SSH-Bibliothek mit Ergänzungen, siehe [WAYTERM.md](Vendor/swift-nio-ssh/WAYTERM.md).

Die Versionsnummer kommt beim Bauen aus `package.json` im Hauptverzeichnis.

## Tests

```sh
cd ios/WaytermKit
swift test
```

Die Tests starten eigene SSH-Server auf `127.0.0.1` und beenden sie wieder. Für die Anmeldung mit Passwort und Einmalcode brauchen sie `npm install` im Hauptverzeichnis.
