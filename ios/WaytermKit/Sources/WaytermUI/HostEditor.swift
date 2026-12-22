import SwiftUI
import WaytermCore

struct HostEditor: View {
    let store: AppStore
    @State var host: SSHHost
    @State private var port = ""
    @State private var password = ""
    @State private var error: String?
    @Environment(\.dismiss) private var dismiss

    private var isNew: Bool { store.host(host.id) == nil }

    /// Hosts that would not lead back to this one.
    private var possibleJumpHosts: [SSHHost] {
        store.hosts.filter { candidate in
            var current: SSHHost? = candidate
            for _ in 0...store.hosts.count {
                guard let hop = current else { return true }
                if hop.id == host.id { return false }
                current = store.host(hop.jumpHostId)
            }
            return false
        }
    }

    private var isValid: Bool {
        ![host.hostname, host.username].contains { $0.trimmingCharacters(in: .whitespaces).isEmpty }
            && Int(port).map { (1...65535).contains($0) } == true
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("Verbindung") {
                    field("Name") { TextField("Optional", text: $host.label) }
                    field("Adresse") { TextField("Hostname oder IP", text: $host.hostname).technicalInput(.url) }
                    field("Port") { TextField("22", text: $port).technicalInput(.number) }
                    field("Benutzer") { TextField("Benutzername", text: $host.username).technicalInput() }
                }
                Section("Anmeldung") {
                    Picker("Methode", selection: $host.authType) {
                        Text("Passwort").tag(AuthType.password)
                        Text("SSH-Schlüssel").tag(AuthType.key)
                    }
                    .pickerStyle(.segmented)
                    switch host.authType {
                    case .password:
                        SecureField(
                            store.hasPassword(host) ? "Gespeichert – zum Ändern eingeben" : "Passwort (leer: beim Verbinden fragen)",
                            text: $password)
                    case .key:
                        if store.keys.isEmpty {
                            Text("Importiere oder erzeuge zuerst einen Schlüssel im Tab „Schlüssel“.")
                                .foregroundStyle(.secondary)
                        } else {
                            Picker("Schlüssel", selection: $host.keyId) {
                                Text("Auswählen").tag(String?.none)
                                ForEach(store.keys) { Text($0.name).tag(Optional($0.id)) }
                            }
                        }
                    }
                }
                Section {
                    Picker("Jump-Host", selection: $host.jumpHostId) {
                        Text("Direkt verbinden").tag(String?.none)
                        ForEach(possibleJumpHosts) { Text($0.displayName).tag(Optional($0.id)) }
                    }
                } footer: {
                    Text("Über einen Jump-Host erreichst du Server, die nur aus dessen Netz erreichbar sind.")
                }
            }
            .formStyle(.grouped)
            .navigationTitle(isNew ? "Neuer Host" : "Host bearbeiten")
            .inlineTitle()
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Abbrechen") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) { Button("Sichern", action: save).disabled(!isValid) }
            }
        }
        .onAppear { port = String(host.port) }
        .errorAlert("Fehler", message: $error)
    }

    private func field<Content: View>(_ name: LocalizedStringKey, @ViewBuilder _ content: () -> Content) -> some View {
        LabeledContent(name) { content().multilineTextAlignment(.trailing) }
    }

    private func save() {
        host.port = Int(port) ?? 22
        host.hostname = host.hostname.trimmingCharacters(in: .whitespaces)
        host.username = host.username.trimmingCharacters(in: .whitespaces)
        if host.keyId != nil || host.authType == .password { host.missingKeyName = nil }
        if host.authType == .password { host.keyId = nil }
        do {
            try store.save(host, password: password.isEmpty ? nil : password)
            dismiss()
        } catch {
            self.error = error.localizedDescription
        }
    }
}
