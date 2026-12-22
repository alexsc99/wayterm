import Foundation

public enum AuthType: String, Codable, Sendable, CaseIterable {
    case password
    case key
}

/// A saved host. Passwords are not part of it, they live in the keychain (see `AppStore`).
public struct SSHHost: Codable, Identifiable, Hashable, Sendable {
    public var id: String
    public var label: String
    public var hostname: String
    public var port: Int
    public var username: String
    public var authType: AuthType
    /// `StoredKey.id` of the key used for `authType == .key`.
    public var keyId: String?
    /// File name of the key a desktop import refers to, until a key with this name is imported.
    public var missingKeyName: String?
    /// Another saved host used as ProxyJump.
    public var jumpHostId: String?
    public var createdAt: Date

    public init(
        id: String = UUID().uuidString, label: String = "", hostname: String = "", port: Int = 22,
        username: String = "", authType: AuthType = .password, keyId: String? = nil, jumpHostId: String? = nil,
        createdAt: Date = Date()
    ) {
        self.id = id
        self.label = label
        self.hostname = hostname
        self.port = port
        self.username = username
        self.authType = authType
        self.keyId = keyId
        self.jumpHostId = jumpHostId
        self.createdAt = createdAt
    }

    public var displayName: String { label.isEmpty ? hostname : label }
    public var address: String { "\(username)@\(hostname)" + (port == 22 ? "" : ":\(port)") }
}

/// Metadata of an imported or generated key; the private part lives in the keychain.
public struct StoredKey: Codable, Identifiable, Hashable, Sendable {
    public var id: String
    public var name: String
    public var algorithm: String
    /// OpenSSH format ("ssh-ed25519 AAAA…"), without comment.
    public var publicKey: String
    public var fingerprint: String
    public var createdAt: Date

    public init(
        id: String = UUID().uuidString, name: String, algorithm: String, publicKey: String, fingerprint: String,
        createdAt: Date = Date()
    ) {
        self.id = id
        self.name = name
        self.algorithm = algorithm
        self.publicKey = publicKey
        self.fingerprint = fingerprint
        self.createdAt = createdAt
    }
}

public struct KnownHost: Codable, Identifiable, Hashable, Sendable {
    public var hostname: String
    public var port: Int
    public var fingerprint: String
    public var algorithm: String

    public var id: String { "\(hostname):\(port)" }

    public init(hostname: String, port: Int, fingerprint: String, algorithm: String) {
        self.hostname = hostname
        self.port = port
        self.fingerprint = fingerprint
        self.algorithm = algorithm
    }
}

public struct CommandSnippet: Codable, Identifiable, Hashable, Sendable {
    public var id: String
    public var title: String
    public var command: String
    public var sendEnter: Bool

    public init(id: String = UUID().uuidString, title: String = "", command: String = "", sendEnter: Bool = true) {
        self.id = id
        self.title = title
        self.command = command
        self.sendEnter = sendEnter
    }

    /// Same defaults as the desktop app.
    public static let defaults: [CommandSnippet] = [
        .init(id: "snip_df", title: "Festplattenbelegung", command: "df -h"),
        .init(id: "snip_ss", title: "Offene Ports", command: "ss -tulpn"),
        .init(
            id: "snip_docker_ps", title: "Laufende Container",
            command: #"docker ps --format "table {{.Names}}\t{{.Status}}\t{{.Ports}}""#),
        .init(id: "snip_journalctl", title: "System-Logs live", command: "journalctl -n 50 -f"),
        .init(id: "snip_systemctl_failed", title: "Fehlgeschlagene Dienste", command: "systemctl --failed"),
    ]
}

public struct AppSettings: Codable, Hashable, Sendable {
    public var terminalTheme = "wayterm-vivid"
    public var fontSize: Double = 13
    public var autoReconnect = true
    public var keepScreenOn = true

    public init() {}

    /// Missing keys keep their defaults, so settings survive updates that add options.
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        terminalTheme = try c.decodeIfPresent(String.self, forKey: .terminalTheme) ?? terminalTheme
        fontSize = try c.decodeIfPresent(Double.self, forKey: .fontSize) ?? fontSize
        autoReconnect = try c.decodeIfPresent(Bool.self, forKey: .autoReconnect) ?? autoReconnect
        keepScreenOn = try c.decodeIfPresent(Bool.self, forKey: .keepScreenOn) ?? keepScreenOn
    }
}
