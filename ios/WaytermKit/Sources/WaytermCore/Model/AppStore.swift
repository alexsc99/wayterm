import Foundation
import Observation

/// Hosts, keys, snippets and settings. Everything except secrets is stored as JSON files, secrets
/// go to the keychain.
@MainActor
@Observable
public final class AppStore {
    public private(set) var hosts: [SSHHost] = []
    public private(set) var keys: [StoredKey] = []
    public private(set) var knownHosts: [KnownHost] = []
    public var snippets: [CommandSnippet] = CommandSnippet.defaults { didSet { persist(snippets, "snippets") } }
    public var settings = AppSettings() { didSet { persist(settings, "settings") } }
    /// Shown by the UI when loading or saving failed.
    public var storageError: String?

    @ObservationIgnored private let directory: URL
    @ObservationIgnored private let secrets: SecretStore
    /// Files that exist but could not be read are never overwritten.
    @ObservationIgnored private var unreadable: Set<String> = []

    public init(directory: URL? = nil, secrets: SecretStore = KeychainStore()) {
        self.directory = directory ?? URL.applicationSupportDirectory.appending(path: "Wayterm")
        self.secrets = secrets
        do {
            try FileManager.default.createDirectory(at: self.directory, withIntermediateDirectories: true)
        } catch {
            storageError = "Der Datenordner konnte nicht angelegt werden: \(error.localizedDescription)"
        }
        hosts = load("hosts") ?? []
        keys = load("keys") ?? []
        knownHosts = load("known-hosts") ?? []
        // Observers do not run in the initializer, so loading does not write the files again.
        snippets = load("snippets") ?? CommandSnippet.defaults
        settings = load("settings") ?? AppSettings()
    }

    // MARK: Hosts

    public func host(_ id: String?) -> SSHHost? { hosts.first { $0.id == id } }

    /// - Parameter password: nil keeps the stored password.
    public func save(_ host: SSHHost, password: String?) throws {
        if host.authType == .key {
            try secrets.delete(Self.passwordAccount(host.id))
        } else if let password {
            try secrets.writeString(password, account: Self.passwordAccount(host.id))
        }
        if let index = hosts.firstIndex(where: { $0.id == host.id }) {
            hosts[index] = host
        } else {
            hosts.append(host)
        }
        persist(hosts, "hosts")
    }

    public func delete(_ host: SSHHost) throws {
        try secrets.delete(Self.passwordAccount(host.id))
        hosts.removeAll { $0.id == host.id }
        persist(hosts, "hosts")
    }

    public func hasPassword(_ host: SSHHost) -> Bool {
        (try? secrets.read(Self.passwordAccount(host.id)))?.isEmpty == false
    }

    public func password(_ host: SSHHost) throws -> String? {
        try secrets.readString(Self.passwordAccount(host.id))
    }

    /// Adds the hosts of a desktop `hosts.json`. Its passwords are encrypted for the Mac's keychain
    /// and stay there. Hosts that already exist here are not changed.
    public func importDesktopHosts(_ data: Data) throws -> (added: Int, skipped: Int) {
        let entries: [DesktopHost]
        do {
            entries = try JSONDecoder().decode([DesktopHost].self, from: data)
        } catch {
            throw ImportError.notAHostFile
        }
        var added = 0
        for entry in entries where !entry.hostname.isEmpty && host(entry.id) == nil {
            var host = entry.host
            if let key = keys.first(where: { $0.name == host.missingKeyName }) {
                host.keyId = key.id
                host.missingKeyName = nil
            }
            hosts.append(host)
            added += 1
        }
        persist(hosts, "hosts")
        return (added, entries.count - added)
    }

    // MARK: Keys

    @discardableResult
    public func addKey(name: String, file: String, passphrase: String?) async throws -> StoredKey {
        let parsed = try await Self.parse(file, passphrase: passphrase)
        if let existing = keys.first(where: { $0.publicKey == parsed.publicKey }) {
            throw ImportError.keyExists(existing.name)
        }
        let key = StoredKey(
            name: name, algorithm: parsed.algorithm, publicKey: parsed.publicKey, fingerprint: parsed.fingerprint)
        try secrets.writeString(file, account: Self.keyAccount(key.id))
        try secrets.writeString(passphrase, account: Self.passphraseAccount(key.id))
        keys.append(key)
        persist(keys, "keys")

        for index in hosts.indices where hosts[index].missingKeyName == name && hosts[index].keyId == nil {
            hosts[index].keyId = key.id
            hosts[index].missingKeyName = nil
        }
        persist(hosts, "hosts")
        return key
    }

    public func delete(_ key: StoredKey) throws {
        try secrets.delete(Self.keyAccount(key.id))
        try secrets.delete(Self.passphraseAccount(key.id))
        keys.removeAll { $0.id == key.id }
        persist(keys, "keys")
        for index in hosts.indices where hosts[index].keyId == key.id { hosts[index].keyId = nil }
        persist(hosts, "hosts")
    }

    public func hosts(using key: StoredKey) -> [SSHHost] { hosts.filter { $0.keyId == key.id } }

    // MARK: Known hosts

    public func knownHost(_ hostname: String, port: Int) -> KnownHost? {
        knownHosts.first { $0.hostname == hostname.lowercased() && $0.port == port }
    }

    public func trust(_ key: HostKey, hostname: String, port: Int) {
        knownHosts.append(
            .init(hostname: hostname.lowercased(), port: port, fingerprint: key.fingerprint, algorithm: key.algorithm))
        persist(knownHosts, "known-hosts")
    }

    public func forget(_ host: KnownHost) {
        knownHosts.removeAll { $0.id == host.id }
        persist(knownHosts, "known-hosts")
    }

    // MARK: Connecting

    /// Hops to a host including credentials, outermost jump host first. A missing password stays nil.
    public func endpoints(for host: SSHHost) async throws -> [SSHEndpoint] {
        var chain = [host]
        while let jumpId = chain[0].jumpHostId {
            guard let jump = self.host(jumpId) else { throw SSHError.jumpHostMissing(chain[0].displayName) }
            guard !chain.contains(where: { $0.id == jumpId }), chain.count <= 5 else { throw SSHError.jumpHostLoop }
            chain.insert(jump, at: 0)
        }
        var endpoints: [SSHEndpoint] = []
        for hop in chain {
            var endpoint = SSHEndpoint(
                name: hop.displayName, hostname: hop.hostname, port: hop.port, username: hop.username)
            switch hop.authType {
            case .password:
                endpoint.password = try password(hop)
            case .key:
                guard let id = hop.keyId, let file = try secrets.readString(Self.keyAccount(id)) else {
                    if hop.id == host.id { throw SSHError.missingKey }
                    throw SSHError.jumpHost(hop.displayName, SSHError.missingKey.localizedDescription)
                }
                let passphrase = try secrets.readString(Self.passphraseAccount(id))
                endpoint.privateKey = try await Self.parse(file, passphrase: passphrase)
            }
            endpoints.append(endpoint)
        }
        return endpoints
    }

    /// Off the main actor: decrypting a key deliberately takes a noticeable amount of time.
    private nonisolated static func parse(_ file: String, passphrase: String?) async throws -> ParsedPrivateKey {
        try await Task.detached { try PrivateKeyFile.parse(file, passphrase: passphrase) }.value
    }

    // MARK: Files

    private static func passwordAccount(_ hostId: String) -> String { "host.\(hostId).password" }
    private static func keyAccount(_ keyId: String) -> String { "key.\(keyId).private" }
    private static func passphraseAccount(_ keyId: String) -> String { "key.\(keyId).passphrase" }

    private func url(_ name: String) -> URL { directory.appending(path: "\(name).json") }

    private func load<T: Decodable>(_ name: String) -> T? {
        guard FileManager.default.fileExists(atPath: url(name).path) else { return nil }
        do {
            return try JSONDecoder().decode(T.self, from: Data(contentsOf: url(name)))
        } catch {
            unreadable.insert(name)
            storageError = "\(name).json konnte nicht gelesen werden und wird nicht überschrieben."
            return nil
        }
    }

    private func persist<T: Encodable>(_ value: T, _ name: String) {
        guard !unreadable.contains(name) else { return }
        do {
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
            var options: Data.WritingOptions = [.atomic]
            #if os(iOS)
            options.insert(.completeFileProtection)
            #endif
            try encoder.encode(value).write(to: url(name), options: options)
        } catch {
            storageError = "Speichern fehlgeschlagen: \(error.localizedDescription)"
        }
    }
}

public enum ImportError: LocalizedError, Equatable {
    case notAHostFile
    case keyExists(String)

    public var errorDescription: String? {
        switch self {
        case .notAHostFile: "Die Datei ist keine Hostliste (hosts.json) der Desktop-App."
        case .keyExists(let name): "Dieser Schlüssel ist bereits als „\(name)“ gespeichert."
        }
    }
}

/// Entry of the desktop app's `hosts.json` (`SSHHost` in `src/types/index.ts`).
private struct DesktopHost: Decodable {
    var id: String
    var label: String?
    var hostname: String
    var port: Int?
    var username: String?
    var authType: String?
    var keyPath: String?
    var jumpHostId: String?
    var createdAt: Double?

    var host: SSHHost {
        var host = SSHHost(
            id: id, label: label ?? "", hostname: hostname, port: port ?? 22, username: username ?? "root",
            authType: authType == "password" ? .password : .key, jumpHostId: jumpHostId,
            createdAt: createdAt.map { Date(timeIntervalSince1970: $0 / 1000) } ?? Date())
        if host.authType == .key {
            // Without a path the desktop app uses the default key.
            host.missingKeyName = keyPath.flatMap { $0.isEmpty ? nil : RemotePath.name($0) } ?? "id_ed25519"
        }
        return host
    }
}

/// Trust on first use: unknown keys are confirmed by the user, changed keys are always rejected.
@MainActor
public final class HostKeyPolicy: HostKeyVerifier {
    public struct Question: Sendable {
        public let key: HostKey
        public let hostname: String
        public let port: Int
    }

    private let store: AppStore
    private let ask: @MainActor (Question) async -> Bool

    public init(store: AppStore, ask: @escaping @MainActor (Question) async -> Bool) {
        self.store = store
        self.ask = ask
    }

    public func verify(_ key: HostKey, hostname: String, port: Int) async throws {
        if try isTrusted(key, hostname: hostname, port: port) { return }
        guard await ask(Question(key: key, hostname: hostname, port: port)) else { throw SSHError.hostKeyRejected }
        // A parallel connection to the same host may have been confirmed in the meantime.
        if try !isTrusted(key, hostname: hostname, port: port) {
            store.trust(key, hostname: hostname, port: port)
        }
    }

    private func isTrusted(_ key: HostKey, hostname: String, port: Int) throws -> Bool {
        guard let known = store.knownHost(hostname, port: port) else { return false }
        guard known.fingerprint == key.fingerprint else {
            throw SSHError.hostKeyChanged(
                host: "\(hostname):\(port)", expected: known.fingerprint, received: key.fingerprint)
        }
        return true
    }
}
