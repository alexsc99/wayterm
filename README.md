# Wayterm

SSH-, SFTP-, SCP- und Seriell-Terminal für macOS (Apple Silicon) und Windows (64 Bit), gebaut mit Electron, React und xterm.js.

## Herunterladen

Unter [Releases](https://github.com/alexsc99/wayterm/releases/latest) liegen beide Versionen:

- **Windows 10 und 11:** `Wayterm-…-Windows-Setup.exe` herunterladen und starten. Administratorrechte sind nicht nötig. Ohne Installation: `Wayterm-…-Windows.zip` entpacken und `Wayterm.exe` starten.
- **macOS (Apple Silicon):** `Wayterm-…-Mac.zip` entpacken und `Wayterm.app` in den Ordner „Programme“ ziehen.

Beide sind nicht mit einem gekauften Zertifikat signiert, deshalb warnt das System beim ersten Start:

- **Windows:** im Hinweis von SmartScreen auf **Weitere Informationen** und dann auf **Trotzdem ausführen** klicken.
- **macOS:** die Meldung schließen, dann unter **Systemeinstellungen › Datenschutz & Sicherheit** auf **Dennoch öffnen** klicken.

Ob eine Datei unverändert ist, zeigt der Vergleich mit `SHA256SUMS.txt` aus demselben Release.

## Funktionen

- **Dashboard (Startseite):** je Host eine Karte mit CPU, RAM, vollster Festplatte, Laufzeit und Status, ohne ein Terminal zu öffnen. Wayterm meldet sich dafür mit den gespeicherten Zugangsdaten selbst an und fragt alle 15 Sekunden nach, solange die Seite zu sehen ist. Fragen stellt es dabei nie: Fehlt ein Passwort, ist ein Host-Schlüssel nicht bestätigt oder braucht die Anmeldung einen Code, steht dort „Anmeldung nötig“, und ein Klick auf die Karte führt zur Anmeldung. Eine abgelehnte Anmeldung wird erst wiederholt, wenn sich am Zugang etwas ändert oder du aktualisierst. Ein Klick zeigt sonst den Server-Überblick daneben.
- **Terminals:** lokale Shell, SSH und serielle Verbindungen in Tabs, Split-Ansicht mit zwei, drei oder vier Bereichen (⌘D / ⌘⇧D / ⌘⌥G, Bereiche tauschen, Trenner per Doppelklick zurücksetzen), Suche, Befehlspalette (⌘⇧P)
- **Eigene Fenster:** Einen Tab oder die Kopfzeile eines geteilten Bereichs aus dem Fenster ziehen, und das Terminal bekommt dort ein eigenes Fenster (auch ⌘⇧N oder der Knopf in der Werkzeugleiste). Die Sitzung läuft dabei ohne Unterbrechung weiter. Schließt du das eigene Fenster, kommt der Tab ins Hauptfenster zurück; ⌘W beendet die Sitzung wie sonst auch. Die eigenen Fenster gehören zum Hauptfenster und enden mit ihm, vorher fragt Wayterm nach. Nach einem Neustart liegen alle Tabs wieder im Hauptfenster.
- **Tab-Gruppen:** offene Tabs samt Aufteilung unter einem Namen speichern und später alle zusammen wieder öffnen
- **Hosts:** in Ordnern, nach Namen sortiert, mit Farben und Favoriten. Karten lassen sich mit der Maus in einen Ordner ziehen, mehrere auf einmal nach ⌘-Klick (auf Windows Strg-Klick). Je Host ein Startbefehl (z. B. `tmux new -A -s main`). Produktivserver sind überall rot markiert, und mehrzeiliges Einfügen fragt dort immer nach.
- **Zugangsdaten:** einen Benutzer mit Passwort oder Schlüssel einmal speichern und beliebig vielen Hosts zuweisen, auch mehreren auf einmal. Änderst du dort das Passwort, gilt es für alle. Ein Eintrag kann Standard für neue Hosts sein, und jeder Host kann weiter eigene Daten haben. Damit ein falsches gemeinsames Passwort kein Konto sperrt, probiert Wayterm es zuerst bei einem Server und erst danach bei den anderen. Lehnen zwei nacheinander es ab, geht es von selbst nirgends mehr hin, und Wayterm fragt dich.
- **Sammelbefehl:** einen Befehl oder ein Snippet auf vielen Servern gleichzeitig ausführen, mit Ergebnis je Host. Vierzehn fertige Befehle sind dabei, zum Beispiel für verfügbare Updates, nötige Neustarts oder Fehler im Log; sie zeigen nur etwas an und ändern nichts.
- **Server-Überblick:** Auslastung, Festplatten, Prozesse sowie Docker- und Podman-Container (starten, stoppen, Logs) neben dem Terminal und dem Dashboard. Auf dem Server muss dafür nichts installiert werden. CPU, Arbeitsspeicher und Benutzer stehen auch in der Statusleiste, ohne SSH-Tab die Werte des Macs. Für die Werte eines Servers meldet sich Wayterm dort ein zweites Mal an; das lässt sich in den Terminal-Einstellungen abschalten.
- **Eingabe:** macOS-Textnavigation (⌘←/⌘→ Zeilenanfang/-ende, ⌘⌫ Zeile löschen, ⌥←/⌥→ Wortsprung), Befehlseditor mit Verlauf pro Host (⌘E, Senden mit ⌘↵), Snippets mit Platzhaltern (`{{name}}`, `{{name:standard}}`), gespeichertes SSH-Passwort senden (⌘⌥P), Broadcast-Eingabe an frei wählbare Sitzungen
- **Shell-Integration** (OSC 7/133; lokal für zsh, bash und fish automatisch, für SSH-Hosts per Host-Einstellung): Befehlsmarken mit Exit-Status am Rand, zum vorherigen/nächsten Prompt springen (⌘↑/⌘↓), Ausgabe des letzten Befehls kopieren (⌘⇧A), Benachrichtigung, wenn lange Befehle im Hintergrund enden, SFTP und „Duplizieren“ im aktuellen Verzeichnis. Für SSH startet Wayterm die Shell über einen Exec-Kanal mit temporären Startdateien; auf dem Server bleibt nichts zurück, die Begrüßung (MOTD) entfällt dabei.
- **Kopieren beim Markieren:** Markierter Text landet sofort in der Zwischenablage (abschaltbar in den Terminal-Einstellungen). Das gilt auch für Text, den tmux und ähnliche Programme nach dem Markieren mit der Maus selbst kopieren. Fängt ein Programm die Maus ab, ohne zu kopieren, hilft beim Markieren die gedrückte ⌥-Taste, auf Windows Umschalt.
- **Ausgabe:** Live-Hervorhebung mit eigenen Regeln und Triggern (Mitteilung bei Treffer), Fenstertitel der Shell als Tab-Name, OSC 52 (Programme schreiben jederzeit in die Zwischenablage, optional), korrekte Breite von Emoji/CJK (Unicode 11)
- **Erscheinungsbild (⌘,):** App-Themes (dunkel und hell) mit wählbarer Akzentfarbe, Terminal-Themes als Vorlagen oder mit frei einstellbaren Farben
- **Hintergrund:** Eigene Farbe für App und Terminal, die Schriftfarben passen sich an. Mit der Deckkraft unter 100 % scheint durch, was hinter dem Fenster liegt, klar oder als Milchglas; Schrift und Dialoge bleiben deckend. Unter Windows geht das ab Windows 11 (22H2) als Milchglas. Sonst wird dort das ganze Fenster durchsichtig, auch die Schrift.
- **SSH:** Anmeldung mit Passwort, Schlüssel oder ssh-agent, auch mit zweitem Faktor (Einmalcode oder Bestätigung auf dem Handy), Jump-Host (ProxyJump), Proxy-Befehl (ProxyCommand, z. B. für gcloud, AWS SSM oder cloudflared), Agent-Weiterleitung, Host-Key-Prüfung. Braucht die Anmeldung dich selbst, teilen sich Terminals, Dateimanager und Tunnel eine Verbindung: ein Code genügt für alle.
- **Tunnel:** Port-Weiterleitungen (`-L`, `-R`, `-D`/SOCKS5) starten mit dem ersten Terminal oder über „Tunnel“ auf der Host-Karte und laufen ohne offenen Tab weiter, bis du sie in der Statusleiste stoppst oder Wayterm beendest. Nach einer Unterbrechung kommen sie von selbst zurück; braucht der Host dich für die Anmeldung, warten sie, bis du dich wieder anmeldest. Einen gestoppten Tunnel startest du über „Tunnel“ auf der Host-Karte wieder.
- **Stabilität:** Flusskontrolle bei schneller Ausgabe, automatische SSH-Wiederverbindung, Tabs samt Terminal-Inhalt nach dem Neustart wiederherstellen
- **Dateien:** SFTP-Explorer mit SCP-Fallback, Mehrfachauswahl, Sortieren und Filtern, Warteschlange für Übertragungen, Zugriffsrechte ändern, Drag & Drop auch in den Finder, Editor für Remote-Dateien, Pfadzeile zum direkten Eintippen des Zielverzeichnisses (lokal und remote, z. B. `/opt` oder `~/logs`)
- **Schlüssel:** Verwaltung der Schlüssel in `~/.ssh` (OpenSSH und PuTTY-PPK erkennen, Schlüssel erzeugen, öffentlichen Schlüssel auf einen Server bringen und die Anmeldung damit testen)
- **Sitzungsprotokoll** in Dateien (optional, Einstellung im Terminal)
- **Sicherung:** Hosts, Zugangsdaten, Ordner, Snippets, Tab-Gruppen und Einstellungen als Datei sichern und übernehmen. Passwörter sind nur dabei, wenn du ein Sicherungs-Passwort festlegst, und dann verschlüsselt.
- Import von Hosts aus `~/.ssh/config`, samt ProxyJump und ProxyCommand

Gespeicherte Passwörter werden mit dem Schlüsselbund von macOS oder der Datenschutz-Schnittstelle von Windows (DPAPI) verschlüsselt (Electron `safeStorage`).

## Unterschiede auf Windows

- **Tastenkürzel:** Statt ⌘ gilt Strg. Im Terminal kommt Umschalt dazu, damit Strg+C, Strg+D und die anderen bei der Shell ankommen: Strg+Umschalt+T neuer Tab, +W schließen, +F suchen, +K leeren, +E Befehlseditor, +P Befehlspalette, +D und +S teilen, +G Raster, +N eigenes Fenster, +A letzte Ausgabe kopieren, +L Passwort senden. Strg+C kopiert, wenn etwas markiert ist, und unterbricht sonst. Alt+Pfeil wechselt den Bereich. Die Kürzel stehen auch an den Knöpfen.
- **Lokales Terminal:** PowerShell 7, wenn sie installiert ist, sonst Windows PowerShell. Die Shell-Integration gibt es dort nicht, für SSH-Hosts aber schon.
- **Dateien:** Laufwerke wechselst du in der Pfadzeile über „PC“. Zeichen, die Windows in Dateinamen nicht erlaubt, werden beim Herunterladen durch gleich aussehende ersetzt.
- **ssh-agent:** Wayterm nutzt den Dienst „OpenSSH Authentication Agent“, wenn er läuft.
- **Tunnel** enden mit dem Fenster, weil Windows die App dann beendet.
- **Umzug vom Mac:** auf dem Mac eine Sicherung mit Passwort anlegen und auf dem PC einspielen. Schlüsseldateien kopierst du selbst nach `C:\Users\…\.ssh`.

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
npm run dist:win        # Windows-Installer und Zip, auf einem Windows-PC auszuführen
```

Die App wird mit dem selbst erstellten Zertifikat „Wayterm Local Signing“ signiert. Dadurch bleibt ihre Identität über Neubauten hinweg gleich, und „Immer erlauben“ beim Zugriff auf den Schlüsselbund gilt dauerhaft. Fehlt das Zertifikat, wird ad hoc signiert; dann fragt macOS nach jedem Neubau wieder nach dem Schlüsselbund-Passwort.

`ssh2` ist auf eine Version festgelegt, weil Wayterm interne Funktionen der Bibliothek nutzt (`SshLogin.ts`, `SharedConnection.ts`). Nach einem Wechsel der Version `npm test` laufen lassen.

Die App ist nicht notarisiert; auf anderen Macs warnt Gatekeeper beim ersten Start.

### Neue Version veröffentlichen

Version in `package.json` und `package-lock.json` erhöhen, den Text des Releases nach `.github/releases/v<Version>.md` schreiben, committen und einen Tag pushen:

```sh
git tag v1.17.0 && git push origin v1.17.0
```

GitHub baut dann beide Versionen auf eigenen Rechnern und prüft sie (`.github/workflows/release.yml`). Das Release erscheint, sobald die Windows-Version fertig ist. Die Mac-Version kommt automatisch dazu, bis dahin steht ein Hinweis im Text des Releases.

Manchmal hat GitHub keinen Mac-Rechner frei. Der Lauf versucht es dann mit einem zweiten Modell und endet nach etwa einer halben Stunde als fehlgeschlagen. Das Release mit der Windows-Version bleibt bestehen. Für die Mac-Version später unter „Actions“ den Lauf öffnen und „Re-run jobs“ → „Re-run failed jobs“ wählen.

Auf GitHub laufen die meisten Tests unter Linux und entscheiden über das Release. Einige brauchen einen Mac. Deshalb vor dem Tag auf dem eigenen Mac `npm test` ausführen.

## Daten

Hosts, Zugangsdaten, Host-Keys und Einstellungen liegen unter `~/Library/Application Support/putty-plus`, auf Windows unter `%APPDATA%\putty-plus`. Der Ordner trägt noch den Namen aus der Zeit vor der Umbenennung in Wayterm. Der interne App-Name ist absichtlich festgehalten (`electron/main.ts`), weil sich daran auch der Schlüsselbund-Eintrag `putty-plus Safe Storage` orientiert, der die gespeicherten Passwörter schützt.

Dort liegen außerdem die Startdateien der lokalen Shell-Integration (`shell-integration/`) und beim Beenden der Terminal-Inhalt offener Tabs (`scrollback/`, nur für den Besitzer lesbar, wird beim nächsten Start eingelesen und gelöscht). Der gespeicherte Inhalt kann Geheimnisse enthalten; die Option lässt sich in den Terminal-Einstellungen abschalten.

## Lizenz

[MIT](LICENSE)
