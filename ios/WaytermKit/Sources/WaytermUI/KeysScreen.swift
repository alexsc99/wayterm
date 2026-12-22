import SwiftUI
import UniformTypeIdentifiers
import WaytermCore

struct KeysScreen: View {
    let store: AppStore
    @State private var importsFile = false
    @State private var draft: KeyDraft?
    @State private var generates = false
    @State private var newName = ""
    @State private var deleted: StoredKey?
    @State private var error: String?

    var body: some View {
        NavigationStack {
            List(store.keys) { key in
                NavigationLink { KeyDetails(key: key, hosts: store.hosts(using: key)) } label: {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(key.name)
                        Text(key.algorithm).font(.caption.monospaced()).foregroundStyle(.secondary)
                    }
                }
                .swipeActions(allowsFullSwipe: false) {
                    Button("Löschen", systemImage: "trash") { deleted = key }.tint(.red)
                }
            }
            .overlay {
                if store.keys.isEmpty {
                    ContentUnavailableView(
                        "Keine Schlüssel", systemImage: "key",
                        description: Text("Importiere einen vorhandenen SSH-Schlüssel oder erzeuge einen neuen für dieses Gerät."))
                }
            }
            .navigationTitle("Schlüssel")
            .toolbar {
                Menu("Hinzufügen", systemImage: "plus") {
                    Button("Aus Datei importieren", systemImage: "doc") { importsFile = true }
                    Button("Aus Zwischenablage", systemImage: "doc.on.clipboard") {
                        draft = KeyDraft(name: "", file: Clipboard.text ?? "")
                    }
                    Button("Neu erzeugen (Ed25519)", systemImage: "wand.and.stars") { generates = true }
                }
            }
        }
        .fileImporter(isPresented: $importsFile, allowedContentTypes: [.item]) { result in
            do {
                let url = try result.get(), data = try url.readSecurely()
                // Key files are a few kilobytes; this catches a wrong selection.
                guard data.count < 100_000, let text = String(data: data, encoding: .utf8) else {
                    throw PrivateKeyError.damaged
                }
                draft = KeyDraft(name: url.lastPathComponent, file: text)
            } catch {
                self.error = error.localizedDescription
            }
        }
        .sheet(item: $draft) { KeyImport(store: store, draft: $0) }
        .alert("Neuer Schlüssel", isPresented: $generates) {
            TextField("Name", text: $newName)
            Button("Abbrechen", role: .cancel) {}
            Button("Erzeugen", action: generate)
        } message: {
            Text("Der private Schlüssel bleibt auf diesem Gerät. Den öffentlichen trägst du auf dem Server in ~/.ssh/authorized_keys ein.")
        }
        .confirmationDialog(
            "\(deleted?.name ?? "") löschen?",
            isPresented: .init(get: { deleted != nil }, set: { if !$0 { deleted = nil } }), titleVisibility: .visible,
            presenting: deleted
        ) { key in
            Button("Schlüssel löschen", role: .destructive) {
                do { try store.delete(key) } catch { self.error = error.localizedDescription }
            }
        } message: { key in
            let count = store.hosts(using: key).count
            Text(
                (count == 0 ? "" : count == 1 ? "Ein Host verwendet diesen Schlüssel. " : "\(count) Hosts verwenden diesen Schlüssel. ")
                    + "Er wird von diesem Gerät gelöscht und lässt sich nicht wiederherstellen.")
        }
        .errorAlert("Fehler", message: $error)
    }

    private func generate() {
        let name = newName.trimmingCharacters(in: .whitespaces)
        newName = ""
        Task {
            do {
                let file = PrivateKeyFile.generateEd25519(comment: name.isEmpty ? "Wayterm" : name)
                try await store.addKey(name: name.isEmpty ? "Wayterm" : name, file: file, passphrase: nil)
            } catch {
                self.error = error.localizedDescription
            }
        }
    }
}

struct KeyDraft: Identifiable {
    let id = UUID()
    var name: String
    var file: String
}

private struct KeyImport: View {
    let store: AppStore
    @State var draft: KeyDraft
    @State private var passphrase = ""
    @State private var error: String?
    @State private var isSaving = false
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Name", text: $draft.name).technicalInput()
                    SecureField("Passphrase (falls vorhanden)", text: $passphrase)
                } footer: {
                    Text(error ?? "Schlüssel und Passphrase werden im Schlüsselbund dieses Geräts gespeichert.")
                        .foregroundStyle(error == nil ? AnyShapeStyle(.secondary) : AnyShapeStyle(.red))
                }
                Section("Privater Schlüssel") {
                    TextField("-----BEGIN OPENSSH PRIVATE KEY-----", text: $draft.file, axis: .vertical)
                        .font(.caption2.monospaced()).lineLimit(6...12).technicalInput()
                }
            }
            .formStyle(.grouped)
            .navigationTitle("Schlüssel importieren")
            .inlineTitle()
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Abbrechen") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Importieren", action: save).disabled(draft.name.isEmpty || draft.file.isEmpty || isSaving)
                }
            }
        }
    }

    private func save() {
        isSaving = true
        Task {
            defer { isSaving = false }
            do {
                try await store.addKey(
                    name: draft.name, file: draft.file, passphrase: passphrase.isEmpty ? nil : passphrase)
                dismiss()
            } catch {
                self.error = error.localizedDescription
            }
        }
    }
}

private struct KeyDetails: View {
    let key: StoredKey
    let hosts: [SSHHost]
    @State private var copied = false

    private var publicLine: String { "\(key.publicKey) \(key.name)" }

    var body: some View {
        Form {
            Section("Fingerabdruck") { Text(key.fingerprint).font(.caption.monospaced()).textSelection(.enabled) }
            Section {
                Text(publicLine).font(.caption2.monospaced()).textSelection(.enabled)
                Button(copied ? "Kopiert" : "Kopieren", systemImage: copied ? "checkmark" : "doc.on.doc") {
                    Clipboard.text = publicLine
                    copied = true
                }
                ShareLink("Teilen", item: publicLine)
            } header: {
                Text("Öffentlicher Schlüssel")
            } footer: {
                Text("Diese Zeile gehört auf dem Server in ~/.ssh/authorized_keys.")
            }
            if !hosts.isEmpty {
                Section("Verwendet von") { ForEach(hosts) { Text($0.displayName) } }
            }
        }
        .formStyle(.grouped)
        .navigationTitle(key.name)
        .inlineTitle()
    }
}
