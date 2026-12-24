import Observation
import QuickLook
import SwiftUI
import UniformTypeIdentifiers
import WaytermCore

/// SFTP browser of one host. Uses the connection of an open terminal if there is one.
@MainActor
@Observable
final class FileBrowser {
    struct Transfer: Equatable {
        var name: String
        var done: UInt64 = 0
        var total: UInt64
    }

    let host: SSHHost
    let questions: ConnectionQuestions
    private(set) var path = ""
    private(set) var files: [RemoteFile] = []
    private(set) var isLoading = false
    private(set) var transfer: Transfer?
    private(set) var connectionError: String?
    var error: String?
    /// Downloaded file shown in the preview, from where it can be shared or saved.
    var preview: URL?

    @ObservationIgnored private let connector: HostConnector
    @ObservationIgnored private let shared: SSHConnection?
    @ObservationIgnored private let startPath: String?
    @ObservationIgnored private var connection: SSHConnection?
    @ObservationIgnored private var sftp: SFTPClient?
    @ObservationIgnored private var home = "/"
    @ObservationIgnored private var transferTask: Task<Void, Never>?
    @ObservationIgnored private let downloads = FileManager.default.temporaryDirectory.appending(
        path: "downloads-\(UUID().uuidString)")

    init(connector: HostConnector, sharing connection: SSHConnection? = nil, startPath: String? = nil) {
        self.connector = connector
        host = connector.host
        questions = connector.questions
        shared = connection
        self.startPath = startPath
    }

    func start() async {
        connectionError = nil
        isLoading = true
        defer { isLoading = false }
        do {
            let sftp = try await openSFTP()
            self.sftp = sftp
            // `stop` may have come before there was anything to close.
            try Task.checkCancellation()
            home = try await sftp.realPath(".")
            if let startPath, await load(startPath, reportsErrors: false) { return }
            await load(home)
        } catch {
            disconnect()
            connectionError = error is CancellationError ? "Die Verbindung wurde abgebrochen." : error.localizedDescription
        }
    }

    private func openSFTP() async throws -> SFTPClient {
        if let shared = shared?.share() {
            connection = shared
            do {
                return try await shared.openSFTP()
            } catch where !shared.isActive || error as? SSHError == .noChannel {
                // Only then another login helps, for which the user may be needed again.
                shared.close()
            }
        }
        let own = try await connector.connect()
        connection = own
        return try await own.openSFTP()
    }

    func stop() {
        transferTask?.cancel()
        disconnect()
        try? FileManager.default.removeItem(at: downloads)
    }

    private func disconnect() {
        sftp?.close()
        connection?.close()
    }

    func open(_ input: String) async {
        guard let sftp else { return }
        do {
            await load(try await sftp.realPath(RemotePath.resolve(input, in: path, home: home)))
        } catch {
            self.error = error.localizedDescription
        }
    }

    func reload() async { await load(path) }

    @discardableResult
    private func load(_ newPath: String, reportsErrors: Bool = true) async -> Bool {
        guard let sftp else { return false }
        isLoading = true
        defer { isLoading = false }
        do {
            let list = try await sftp.list(newPath)
            files = list.sorted {
                if $0.isDirectory != $1.isDirectory { return $0.isDirectory }
                return $0.name.localizedStandardCompare($1.name) == .orderedAscending
            }
            path = newPath
            return true
        } catch {
            if reportsErrors { self.error = error.localizedDescription }
            return false
        }
    }

    // MARK: Transfers

    func download(_ file: RemoteFile) {
        transfer(file.name, size: file.size) { sftp, progress in
            // The name comes from the server and must not leave the folder.
            let name = file.name.replacingOccurrences(of: "/", with: "_")
            let folder = self.downloads.appending(path: UUID().uuidString)
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            let target = folder.appending(path: name)
            try await sftp.download(file.path, to: target, progress: progress)
            self.preview = target
        }
    }

    func upload(_ url: URL) {
        let size = (try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
        transfer(url.lastPathComponent, size: UInt64(size)) { sftp, progress in
            let access = url.startAccessingSecurityScopedResource()
            defer { if access { url.stopAccessingSecurityScopedResource() } }
            try await sftp.upload(url, to: RemotePath.join(self.path, url.lastPathComponent), progress: progress)
            await self.reload()
        }
    }

    func exists(_ name: String) -> Bool { files.contains { $0.name == name } }

    func cancelTransfer() { transferTask?.cancel() }

    private func transfer(
        _ name: String, size: UInt64,
        _ operation: @escaping (SFTPClient, @escaping @Sendable (UInt64) -> Void) async throws -> Void
    ) {
        guard let sftp, transfer == nil else { return }
        transfer = Transfer(name: name, total: size)
        transferTask = Task {
            defer { transfer = nil }
            do {
                try await operation(sftp) { done in
                    Task { @MainActor in self.transfer?.done = done }
                }
            } catch is CancellationError {
            } catch {
                self.error = error.localizedDescription
            }
        }
    }

    // MARK: Changes

    func change(_ operation: @escaping (SFTPClient) async throws -> Void) {
        guard let sftp else { return }
        Task {
            do { try await operation(sftp) } catch { self.error = error.localizedDescription }
            await reload()
        }
    }

    func makeDirectory(_ name: String) {
        let target = RemotePath.join(path, name)
        change { try await $0.makeDirectory(target) }
    }

    func rename(_ file: RemoteFile, to name: String) {
        let target = RemotePath.join(path, name)
        change { try await $0.rename(file.path, to: target) }
    }

    func delete(_ file: RemoteFile) { change { try await $0.remove(file) } }
}

struct FilesScreen: View {
    @State var browser: FileBrowser
    @State private var pathInput = ""
    @State private var uploads = false
    @State private var overwritten: URL?
    @State private var createsFolder = false
    @State private var renamed: RemoteFile?
    @State private var deleted: RemoteFile?
    @State private var name = ""
    @State private var attempt = 0
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                TextField("Pfad", text: $pathInput)
                    .font(.callout.monospaced()).technicalInput(.url).textFieldStyle(.roundedBorder)
                    .onSubmit { Task { await browser.open(pathInput) } }
                    .padding(.horizontal).padding(.vertical, 8)
                list
                if let transfer = browser.transfer { TransferBar(transfer: transfer, cancel: browser.cancelTransfer) }
            }
            .navigationTitle(browser.host.displayName)
            .inlineTitle()
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Fertig") { dismiss() } }
                ToolbarItem(placement: .primaryAction) {
                    Menu("Hinzufügen", systemImage: "plus") {
                        Button("Datei hochladen", systemImage: "square.and.arrow.up") { uploads = true }
                            .disabled(browser.transfer != nil)
                        Button("Neuer Ordner", systemImage: "folder.badge.plus") {
                            name = ""
                            createsFolder = true
                        }
                    }
                    .disabled(browser.path.isEmpty)
                }
            }
        }
        .task(id: attempt) { await browser.start() }
        .onDisappear { browser.stop() }
        .onChange(of: browser.path) { pathInput = browser.path }
        .quickLookPreview($browser.preview)
        .fileImporter(isPresented: $uploads, allowedContentTypes: [.item]) { result in
            switch result {
            case .success(let url) where browser.exists(url.lastPathComponent): overwritten = url
            case .success(let url): browser.upload(url)
            case .failure(let error): browser.error = error.localizedDescription
            }
        }
        .modifier(dialogs)
        .errorAlert("Fehler", message: $browser.error)
        .modifier(QuestionAlerts(questions: browser.questions, isActive: browser.connectionError == nil && browser.path.isEmpty))
    }

    private var list: some View {
        List {
            if browser.path.count > 1 {
                Button { Task { await browser.open("..") } } label: {
                    Label("Übergeordneter Ordner", systemImage: "arrow.turn.left.up")
                }
                .listRowBackground(Color.clear)
            }
            ForEach(browser.files) { file in
                Button {
                    if file.isDirectory { Task { await browser.open(file.path) } } else { browser.download(file) }
                } label: {
                    FileRow(file: file)
                }
                .contextMenu {
                    if !file.isDirectory {
                        Button("Laden und teilen", systemImage: "square.and.arrow.down") { browser.download(file) }
                    }
                    Button("Pfad kopieren", systemImage: "doc.on.doc") { Clipboard.text = file.path }
                    Button("Umbenennen", systemImage: "pencil") {
                        name = file.name
                        renamed = file
                    }
                    Button("Löschen", systemImage: "trash", role: .destructive) { deleted = file }
                }
                .swipeActions(allowsFullSwipe: false) {
                    Button("Löschen", systemImage: "trash") { deleted = file }.tint(.red)
                }
                .listRowBackground(Color.clear)
            }
        }
        .listStyle(.plain)
        .refreshable { await browser.reload() }
        .overlay {
            if let error = browser.connectionError {
                ContentUnavailableView {
                    Label("Keine Verbindung", systemImage: "wifi.exclamationmark")
                } description: {
                    Text(error)
                } actions: {
                    Button("Erneut versuchen") { attempt += 1 }.buttonStyle(.borderedProminent)
                }
            } else if browser.isLoading && browser.files.isEmpty {
                ProgressView()
            } else if browser.files.isEmpty && !browser.path.isEmpty {
                ContentUnavailableView("Leerer Ordner", systemImage: "folder")
            }
        }
    }

    private var dialogs: FileDialogs {
        FileDialogs(
            browser: browser, createsFolder: $createsFolder, renamed: $renamed, deleted: $deleted,
            overwritten: $overwritten, name: $name)
    }
}

private struct FileDialogs: ViewModifier {
    let browser: FileBrowser
    @Binding var createsFolder: Bool
    @Binding var renamed: RemoteFile?
    @Binding var deleted: RemoteFile?
    @Binding var overwritten: URL?
    @Binding var name: String

    private var validName: String? {
        let value = name.trimmingCharacters(in: .whitespaces)
        return value.isEmpty || value.contains("/") || value == "." || value == ".." ? nil : value
    }

    private func isPresent<T>(_ item: Binding<T?>) -> Binding<Bool> {
        .init(get: { item.wrappedValue != nil }, set: { if !$0 { item.wrappedValue = nil } })
    }

    func body(content: Content) -> some View {
        content
            .alert("Neuer Ordner", isPresented: $createsFolder) {
                TextField("Name", text: $name).technicalInput()
                Button("Abbrechen", role: .cancel) {}
                Button("Anlegen") { if let validName { browser.makeDirectory(validName) } }
            }
            .alert("Umbenennen", isPresented: isPresent($renamed), presenting: renamed) { file in
                TextField("Name", text: $name).technicalInput()
                Button("Abbrechen", role: .cancel) {}
                Button("Umbenennen") { if let validName { browser.rename(file, to: validName) } }
            }
            .confirmationDialog(
                "„\(deleted?.name ?? "")“ löschen?", isPresented: isPresent($deleted), titleVisibility: .visible,
                presenting: deleted
            ) { file in
                Button("Endgültig löschen", role: .destructive) { browser.delete(file) }
            } message: { file in
                Text(file.isDirectory && !file.isSymlink ? "Ordner lassen sich nur löschen, wenn sie leer sind." : file.path)
            }
            .confirmationDialog(
                "„\(overwritten?.lastPathComponent ?? "")“ überschreiben?", isPresented: isPresent($overwritten),
                titleVisibility: .visible, presenting: overwritten
            ) { url in
                Button("Überschreiben", role: .destructive) { browser.upload(url) }
            } message: { _ in
                Text("Auf dem Server gibt es bereits eine Datei mit diesem Namen.")
            }
    }
}

private struct FileRow: View {
    let file: RemoteFile

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: file.isDirectory ? "folder.fill" : "doc")
                .foregroundStyle(file.isDirectory ? AnyShapeStyle(.blue) : AnyShapeStyle(Color.secondary)).frame(width: 26)
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 4) {
                    Text(file.name).foregroundStyle(Color.primary).lineLimit(1).truncationMode(.middle)
                    if file.isSymlink { Image(systemName: "arrowshape.turn.up.right").font(.caption2).foregroundStyle(.secondary) }
                }
                HStack(spacing: 8) {
                    if !file.isDirectory { Text(Int64(clamping: file.size), format: .byteCount(style: .file)) }
                    if let date = file.modified { Text(date, format: .dateTime.day().month().year().hour().minute()) }
                }
                .font(.caption).foregroundStyle(Color.secondary)
            }
            Spacer(minLength: 0)
        }
        .contentShape(.rect)
    }
}

private struct TransferBar: View {
    let transfer: FileBrowser.Transfer
    let cancel: () -> Void

    var body: some View {
        HStack {
            ProgressView(value: Double(min(transfer.done, transfer.total)), total: Double(max(transfer.total, 1))) {
                Text(transfer.name).font(.caption).lineLimit(1)
            }
            Button("Abbrechen", systemImage: "xmark.circle.fill", action: cancel).labelStyle(.iconOnly)
        }
        .padding()
        .background(.bar)
    }
}
