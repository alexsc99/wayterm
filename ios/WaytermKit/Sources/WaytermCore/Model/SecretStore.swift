import Foundation
import Security

/// Storage for passwords, passphrases and private keys.
public protocol SecretStore: Sendable {
    func read(_ account: String) throws -> Data?
    func write(_ data: Data, account: String) throws
    func delete(_ account: String) throws
}

extension SecretStore {
    public func readString(_ account: String) throws -> String? {
        try read(account).map { String(decoding: $0, as: UTF8.self) }
    }

    /// Stores a non-empty value and removes the entry otherwise.
    public func writeString(_ value: String?, account: String) throws {
        if let value, !value.isEmpty {
            try write(Data(value.utf8), account: account)
        } else {
            try delete(account)
        }
    }
}

public struct KeychainError: LocalizedError {
    public let status: OSStatus

    public var errorDescription: String? {
        let detail = SecCopyErrorMessageString(status, nil) as String? ?? "Fehler \(status)"
        return "Zugriff auf den Schlüsselbund fehlgeschlagen: \(detail)"
    }
}

/// Entries stay on this device (no iCloud sync, not part of backups to other devices) and are only
/// readable while it is unlocked.
public struct KeychainStore: SecretStore {
    private let service: String

    public init(service: String = "com.wayterm.app") {
        self.service = service
    }

    private func query(_ account: String) -> [CFString: Any] {
        [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: service,
            kSecAttrAccount: account,
            kSecUseDataProtectionKeychain: true,
        ]
    }

    public func read(_ account: String) throws -> Data? {
        var request = query(account)
        request[kSecReturnData] = true
        request[kSecMatchLimit] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(request as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess else { throw KeychainError(status: status) }
        return result as? Data
    }

    public func write(_ data: Data, account: String) throws {
        let values: [CFString: Any] = [
            kSecValueData: data,
            kSecAttrAccessible: kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
        ]
        var status = SecItemUpdate(query(account) as CFDictionary, values as CFDictionary)
        if status == errSecItemNotFound {
            status = SecItemAdd(query(account).merging(values) { $1 } as CFDictionary, nil)
        }
        guard status == errSecSuccess else { throw KeychainError(status: status) }
    }

    public func delete(_ account: String) throws {
        let status = SecItemDelete(query(account) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw KeychainError(status: status) }
    }
}

/// For tests and previews.
public final class InMemorySecretStore: SecretStore, @unchecked Sendable {
    private let lock = NSLock()
    private var values: [String: Data] = [:]

    public init() {}

    public func read(_ account: String) throws -> Data? { lock.withLock { values[account] } }
    public func write(_ data: Data, account: String) throws { lock.withLock { values[account] = data } }
    public func delete(_ account: String) throws { lock.withLock { values[account] = nil } }
}
