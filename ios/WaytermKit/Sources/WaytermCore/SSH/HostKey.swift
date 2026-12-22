import CryptoKit
import Foundation
import NIOSSH

/// Type and fingerprint of a public key as shown by `ssh-keygen -l`.
public struct HostKey: Hashable, Sendable {
    public let algorithm: String
    public let fingerprint: String

    init(_ key: NIOSSHPublicKey) {
        let parts = String(openSSHPublicKey: key).split(separator: " ")
        algorithm = String(parts[0])
        let blob = Data(base64Encoded: String(parts[1])) ?? Data()
        let digest = Data(SHA256.hash(data: blob)).base64EncodedString()
        fingerprint = "SHA256:" + digest.trimmingCharacters(in: ["="])
    }

    public init(algorithm: String, fingerprint: String) {
        self.algorithm = algorithm
        self.fingerprint = fingerprint
    }
}

/// Decides whether a server key is accepted. Throwing rejects the connection with that error.
public protocol HostKeyVerifier: Sendable {
    func verify(_ key: HostKey, hostname: String, port: Int) async throws
}
