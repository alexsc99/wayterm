# Wayterm

SSH-, SFTP-, SCP- und Seriell-Terminal für macOS (Apple Silicon), gebaut mit Electron, React und xterm.js.

## Funktionen

- **Terminals:** lokale Shell, SSH und serielle Verbindungen in Tabs, Split-Ansicht mit zwei, drei oder vier Bereichen (⌘D / ⌘⇧D / ⌘⌥G, Bereiche tauschen, Trenner per Doppelklick zurücksetzen), Suche, Befehlspalette (⌘⇧P)
- **Eingabe:** macOS-Textnavigation (⌘←/⌘→ Zeilenanfang/-ende, ⌘⌫ Zeile löschen, ⌥←/⌥→ Wortsprung), Befehlseditor mit Verlauf pro Host (⌘E, Senden mit ⌘↵), Snippets mit Platzhaltern (`{{name}}`, `{{name:standard}}`), gespeichertes SSH-Passwort senden (⌘⌥P), Broadcast-Eingabe an frei wählbare Sitzungen
- **Shell-Integration** (OSC 7/133; lokal für zsh, bash und fish automatisch, für SSH-Hosts per Host-Einstellung): Befehlsmarken mit Exit-Status am Rand, zum vorherigen/nächsten Prompt springen (⌘↑/⌘↓), Ausgabe des letzten Befehls kopieren (⌘⇧A), Benachrichtigung, wenn lange Befehle im Hintergrund enden, SFTP und „Duplizieren“ im aktuellen Verzeichnis. Für SSH startet Wayterm die Shell über einen Exec-Kanal mit temporären Startdateien; auf dem Server bleibt nichts zurück, die Begrüßung (MOTD) entfällt dabei.
- **Ausgabe:** Live-Hervorhebung mit eigenen Regeln und Triggern (Mitteilung bei Treffer), Fenstertitel der Shell als Tab-Name, OSC 52 (Programme schreiben in die Zwischenablage, optional), korrekte Breite von Emoji/CJK (Unicode 11)
- **Erscheinungsbild (⌘,):** App-Themes (dunkel und hell) mit wählbarer Akzentfarbe, Terminal-Themes als Vorlagen oder mit frei einstellbaren Farben
- **SSH:** Passwort-, Schlüssel- und ssh-agent-Anmeldung, Jump-Host (ProxyJump), Agent-Weiterleitung, Port-Weiterleitungen (`-L`, `-R`, `-D`/SOCKS5), Host-Key-Prüfung
- **Stabilität:** Flusskontrolle bei schneller Ausgabe, automatische SSH-Wiederverbindung, Tabs samt Terminal-Inhalt nach dem Neustart wiederherstellen
- **Dateien:** SFTP-Explorer mit SCP-Fallback, Drag & Drop, Editor für Remote-Dateien, Pfadzeile zum direkten Eintippen des Zielverzeichnisses (lokal und remote, z. B. `/opt` oder `~/logs`)
- **Schlüssel:** Verwaltung der Schlüssel in `~/.ssh` (OpenSSH und PuTTY-PPK erkennen, Schlüssel erzeugen)
- **Sitzungsprotokoll** in Dateien (optional, Einstellung im Terminal)
- Import von Hosts aus `~/.ssh/config`

Gespeicherte Passwörter werden mit dem macOS-Schlüsselbund (Electron `safeStorage`) verschlüsselt.

## iPhone und iPad

Unter [`ios/`](ios/README.md) liegt eine eigenständige App für iOS mit SSH-Terminal, SFTP, Snippets, Jump-Hosts und Import der Hosts vom Mac. Gebaut und auf das Gerät gebracht wird sie mit Xcode, die Schritte stehen in [`ios/README.md`](ios/README.md).

## Entwicklung

```sh
npm install
npm run dev        # Vite-Entwicklungsserver (Renderer)
npm run build      # tsc + vite build
npm start          # gebaute App starten
npm run lint
npm test
npm run signing:setup   # einmalig: lokale Signatur-Identität im Anmelde-Schlüsselbund anlegen
npm run install:app     # baut, signiert und installiert nach /Applications/Wayterm.app
```

Die App wird mit dem selbst erstellten Zertifikat „Wayterm Local Signing“ signiert. Dadurch bleibt ihre Identität über Neubauten hinweg gleich, und „Immer erlauben“ beim Zugriff auf den Schlüsselbund gilt dauerhaft. Fehlt das Zertifikat, wird ad hoc signiert; dann fragt macOS nach jedem Neubau wieder nach dem Schlüsselbund-Passwort.

Die App ist nicht notarisiert; auf anderen Macs warnt Gatekeeper beim ersten Start.

## Daten

Hosts, Host-Keys und Einstellungen liegen unter `~/Library/Application Support/putty-plus`. Der Ordner trägt noch den Namen aus der Zeit vor der Umbenennung in Wayterm. Der interne App-Name ist absichtlich festgehalten (`electron/main.ts`), weil sich daran auch der Schlüsselbund-Eintrag `putty-plus Safe Storage` orientiert, der die gespeicherten Passwörter schützt.

Dort liegen außerdem die Startdateien der lokalen Shell-Integration (`shell-integration/`) und beim Beenden der Terminal-Inhalt offener Tabs (`scrollback/`, nur für den Besitzer lesbar, wird beim nächsten Start eingelesen und gelöscht). Der gespeicherte Inhalt kann Geheimnisse enthalten; die Option lässt sich in den Terminal-Einstellungen abschalten.

## Lizenz

[MIT](LICENSE)
