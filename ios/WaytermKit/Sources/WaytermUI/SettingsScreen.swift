import SwiftUI
import WaytermCore

struct SettingsScreen: View {
    @Bindable var store: AppStore

    private var version: String {
        // Written from package.json at build time, see ios/README.md.
        Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "–"
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("Terminal") {
                    Picker("Farbschema", selection: $store.settings.terminalTheme) {
                        ForEach(TerminalTheme.all) { Text($0.label).tag($0.id) }
                    }
                    ThemePreview(theme: .named(store.settings.terminalTheme), fontSize: store.settings.fontSize)
                    Stepper(
                        "Schriftgröße: \(Int(store.settings.fontSize))", value: $store.settings.fontSize, in: 8...24)
                }
                Section {
                    Toggle("Automatisch neu verbinden", isOn: $store.settings.autoReconnect)
                    Toggle("Bildschirm im Terminal anlassen", isOn: $store.settings.keepScreenOn)
                } header: {
                    Text("Verbindung")
                } footer: {
                    Text("iOS hält Apps im Hintergrund nach kurzer Zeit an, dabei bricht die Verbindung ab. Mit tmux oder screen auf dem Server laufen Programme weiter.")
                }
                Section {
                    NavigationLink("Snippets") { SnippetsScreen(store: store) }
                    NavigationLink("Bekannte Hosts") { KnownHostsScreen(store: store) }
                }
                Section { LabeledContent("Version", value: version) }
            }
            .formStyle(.grouped)
            .navigationTitle("Einstellungen")
        }
    }
}

private struct ThemePreview: View {
    let theme: TerminalTheme
    let fontSize: Double

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text("\(Text("user@server").foregroundStyle(Color(rgb: theme.ansi[2]))):\(Text("~").foregroundStyle(Color(rgb: theme.ansi[4])))$ ls")
            HStack(spacing: 5) {
                ForEach(1..<15) { Circle().fill(Color(rgb: theme.ansi[$0])).frame(width: 11, height: 11) }
            }
        }
        .font(.system(size: fontSize, design: .monospaced))
        .foregroundStyle(Color(rgb: theme.foreground))
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(12)
        .background(Color(rgb: theme.background), in: .rect(cornerRadius: 10))
        .accessibilityHidden(true)
    }
}

private struct KnownHostsScreen: View {
    let store: AppStore

    var body: some View {
        List {
            ForEach(store.knownHosts) { host in
                VStack(alignment: .leading, spacing: 2) {
                    Text(host.id)
                    Text("\(host.algorithm)\n\(host.fingerprint)").font(.caption2.monospaced()).foregroundStyle(.secondary)
                }
                .swipeActions { Button("Entfernen", role: .destructive) { store.forget(host) } }
            }
        }
        .overlay {
            if store.knownHosts.isEmpty {
                ContentUnavailableView(
                    "Keine bekannten Hosts", systemImage: "checkmark.shield",
                    description: Text("Bestätigte Host-Schlüssel erscheinen hier."))
            }
        }
        .navigationTitle("Bekannte Hosts")
        .inlineTitle()
    }
}
