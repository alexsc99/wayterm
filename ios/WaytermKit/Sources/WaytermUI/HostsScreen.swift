import SwiftUI
import UniformTypeIdentifiers
import WaytermCore

struct HostsScreen: View {
    @Bindable var model: AppModel
    @State private var search = ""
    @State private var edited: SSHHost?
    @State private var deleted: SSHHost?
    @State private var importsHosts = false
    @State private var notice: String?
    @State private var error: String?

    private var hosts: [SSHHost] {
        model.store.hosts
            .filter { host in
                search.isEmpty
                    || [host.label, host.hostname, host.username].contains { $0.localizedCaseInsensitiveContains(search) }
            }
            .sorted { $0.displayName.localizedStandardCompare($1.displayName) == .orderedAscending }
    }

    var body: some View {
        NavigationStack {
            List {
                if !model.sessions.isEmpty {
                    Section("Offene Terminals") {
                        ForEach(model.sessions) { session in
                            Button { model.show(session) } label: { SessionRow(session: session) }
                                .swipeActions {
                                    Button("Schließen", systemImage: "xmark", role: .destructive) { model.close(session) }
                                }
                        }
                    }
                }
                if !hosts.isEmpty {
                    Section(model.sessions.isEmpty ? "" : "Hosts") {
                        ForEach(hosts) { host in row(host) }
                    }
                }
            }
            .overlay { if model.store.hosts.isEmpty { emptyState } else if hosts.isEmpty { ContentUnavailableView.search(text: search) } }
            .searchable(text: $search, prompt: "Hosts durchsuchen")
            .navigationTitle("Wayterm")
            .toolbar {
                Menu("Hinzufügen", systemImage: "plus") {
                    Button("Neuer Host", systemImage: "server.rack") { edited = SSHHost() }
                    Button("Hosts vom Mac importieren", systemImage: "square.and.arrow.down") { importsHosts = true }
                }
            }
        }
        .sheet(item: $edited) { HostEditor(store: model.store, host: $0) }
        .sheet(item: $model.filesHost) {
            FilesScreen(browser: FileBrowser(connector: model.connector(for: $0), sharing: model.sharedConnection(to: $0)))
        }
        .fileImporter(isPresented: $importsHosts, allowedContentTypes: [.json]) { result in
            do {
                let (added, skipped) = try model.store.importDesktopHosts(try result.get().readSecurely())
                notice = "\(added) Hosts übernommen" + (skipped > 0 ? ", \(skipped) waren schon vorhanden." : ".")
                    + " Passwörter bleiben auf dem Mac und werden beim Verbinden abgefragt. SSH-Schlüssel importierst du unter „Schlüssel“."
            } catch {
                self.error = error.localizedDescription
            }
        }
        .alert("Import abgeschlossen", isPresented: .init(get: { notice != nil }, set: { if !$0 { notice = nil } })) {
            Button("OK") {}
        } message: {
            Text(notice ?? "")
        }
        .confirmationDialog(
            "\(deleted?.displayName ?? "") löschen?",
            isPresented: .init(get: { deleted != nil }, set: { if !$0 { deleted = nil } }), titleVisibility: .visible,
            presenting: deleted
        ) { host in
            Button("Host und Passwort löschen", role: .destructive) {
                do { try model.store.delete(host) } catch { self.error = error.localizedDescription }
            }
        }
        .errorAlert("Fehler", message: $error)
        .modifier(QuestionAlerts(questions: model.questions, isActive: !model.isTerminalVisible && model.filesHost == nil))
    }

    private var emptyState: some View {
        ContentUnavailableView {
            Label("Noch keine Hosts", systemImage: "server.rack")
        } description: {
            Text("Lege einen Host an oder übernimm die Liste der Desktop-App (hosts.json).")
        } actions: {
            Button("Neuer Host") { edited = SSHHost() }.buttonStyle(.borderedProminent)
            Button("Vom Mac importieren") { importsHosts = true }
        }
    }

    private func row(_ host: SSHHost) -> some View {
        Button { model.openTerminal(host) } label: { HostRow(host: host) }
            .contextMenu {
                Button("Terminal", systemImage: "terminal") { model.openTerminal(host) }
                Button("Dateien", systemImage: "folder") { model.filesHost = host }
                Divider()
                Button("Bearbeiten", systemImage: "pencil") { edited = host }
                Button("Löschen", systemImage: "trash", role: .destructive) { deleted = host }
            }
            .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                Button("Löschen", systemImage: "trash") { deleted = host }.tint(.red)
                Button("Bearbeiten", systemImage: "pencil") { edited = host }.tint(.orange)
            }
            .swipeActions(edge: .leading) {
                Button("Dateien", systemImage: "folder") { model.filesHost = host }.tint(.blue)
            }
    }
}

private struct HostRow: View {
    // Rows are button labels: there, .primary would be the tint colour, Color.primary is not.
    let host: SSHHost

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: host.authType == .key ? "key.fill" : "lock.fill")
                .font(.footnote).foregroundStyle(.blue)
                .frame(width: 32, height: 32)
                .background(.blue.opacity(0.14), in: .rect(cornerRadius: 8))
                .accessibilityLabel(host.authType == .key ? "Schlüssel" : "Passwort")
            VStack(alignment: .leading, spacing: 2) {
                Text(host.displayName).foregroundStyle(Color.primary)
                Text(host.address).font(.caption.monospaced()).foregroundStyle(Color.secondary).lineLimit(1)
                if host.authType == .key && host.keyId == nil {
                    Text("Schlüssel fehlt" + (host.missingKeyName.map { ": \($0)" } ?? ""))
                        .font(.caption).foregroundStyle(.orange)
                }
            }
            Spacer(minLength: 0)
        }
        .contentShape(.rect)
    }
}

private struct SessionRow: View {
    let session: TerminalSession

    var body: some View {
        HStack(spacing: 12) {
            Circle().fill(session.statusColor).frame(width: 9, height: 9).frame(width: 32)
            Text(session.title).foregroundStyle(Color.primary).lineLimit(1)
            Spacer()
            Image(systemName: "chevron.up").font(.caption.bold()).foregroundStyle(.tertiary)
        }
        .contentShape(.rect)
    }
}

extension URL {
    /// Reads a file chosen in the file dialog, which lies outside of the app's sandbox.
    func readSecurely() throws -> Data {
        let access = startAccessingSecurityScopedResource()
        defer { if access { stopAccessingSecurityScopedResource() } }
        return try Data(contentsOf: self)
    }
}
