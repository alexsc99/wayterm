//===----------------------------------------------------------------------===//
//
// Wayterm addition, not part of apple/swift-nio-ssh. See WAYTERM.md.
//
// RSA host and user keys with SHA-2 signatures (RFC 8332). The legacy SHA-1 signature
// scheme "ssh-rsa" is deliberately not supported: "ssh-rsa" only occurs as key format name.
//
//===----------------------------------------------------------------------===//

import Foundation
import NIOCore
import NIOFoundationCompat
import Security

/// Signature schemes for RSA keys. The raw value is the SSH algorithm name.
enum RSASignatureAlgorithm: String, Sendable {
    case sha512 = "rsa-sha2-512"
    case sha256 = "rsa-sha2-256"

    var secKeyAlgorithm: SecKeyAlgorithm {
        switch self {
        case .sha512: return .rsaSignatureMessagePKCS1v15SHA512
        case .sha256: return .rsaSignatureMessagePKCS1v15SHA256
        }
    }
}

struct RSASignature: Hashable, Sendable {
    var algorithm: RSASignatureAlgorithm
    var bytes: Data
}

public enum NIOSSHRSAKeyError: Error {
    case invalidKey(String)
    case signingFailed(String)
}

/// SecKey is immutable and documented as thread safe, but not annotated as Sendable.
struct RSAPublicKey: @unchecked Sendable, Hashable {
    /// Same lower bound as OpenSSH's RequiredRSASize default; the upper bound limits the work a
    /// server can cause with a single key.
    static let allowedBits = 1024...16384

    /// Unsigned big-endian integers without leading zeros.
    let modulus: Data
    let publicExponent: Data
    private let key: SecKey

    init(modulus: Data, publicExponent: Data) throws {
        self.modulus = Data(modulus.drop { $0 == 0 })
        self.publicExponent = Data(publicExponent.drop { $0 == 0 })
        let bits = self.modulus.count * 8 - (self.modulus.first?.leadingZeroBitCount ?? 0)
        guard Self.allowedBits.contains(bits), !self.publicExponent.isEmpty, self.publicExponent.count <= 8 else {
            throw NIOSSHRSAKeyError.invalidKey("unsupported RSA key size (\(bits) bits)")
        }
        let attributes: [CFString: Any] = [
            kSecAttrKeyType: kSecAttrKeyTypeRSA,
            kSecAttrKeyClass: kSecAttrKeyClassPublic,
        ]
        let der = Self.pkcs1Sequence([self.modulus, self.publicExponent])
        var error: Unmanaged<CFError>?
        guard let key = SecKeyCreateWithData(der as CFData, attributes as CFDictionary, &error) else {
            throw NIOSSHRSAKeyError.invalidKey(error.map { "\($0.takeRetainedValue())" } ?? "unknown error")
        }
        self.key = key
    }

    func isValidSignature(_ signature: RSASignature, for message: Data) -> Bool {
        // RFC 8332: the signature has the length of the modulus; some implementations strip leading zeros.
        guard !signature.bytes.isEmpty, signature.bytes.count <= self.modulus.count else { return false }
        let padded = Data(count: self.modulus.count - signature.bytes.count) + signature.bytes
        return SecKeyVerifySignature(
            self.key,
            signature.algorithm.secKeyAlgorithm,
            message as CFData,
            padded as CFData,
            nil
        )
    }

    static func == (lhs: RSAPublicKey, rhs: RSAPublicKey) -> Bool {
        lhs.modulus == rhs.modulus && lhs.publicExponent == rhs.publicExponent
    }

    func hash(into hasher: inout Hasher) {
        hasher.combine(self.modulus)
        hasher.combine(self.publicExponent)
    }

    /// DER `SEQUENCE` of unsigned `INTEGER`s, the structure of PKCS#1 keys.
    static func pkcs1Sequence(_ integers: [Data]) -> Data {
        func tlv(_ tag: UInt8, _ content: Data) -> Data {
            var out = Data([tag])
            if content.count < 128 {
                out.append(UInt8(content.count))
            } else {
                let length = withUnsafeBytes(of: UInt32(content.count).bigEndian) { Data($0) }.drop { $0 == 0 }
                out.append(0x80 | UInt8(length.count))
                out.append(length)
            }
            return out + content
        }
        let body = integers.reduce(into: Data()) { result, integer in
            var value = Data(integer.drop { $0 == 0 })
            if value.first.map({ $0 & 0x80 != 0 }) ?? true { value.insert(0, at: value.startIndex) }
            result.append(tlv(0x02, value))
        }
        return tlv(0x30, body)
    }
}

struct RSAPrivateKey: @unchecked Sendable {
    let publicKey: RSAPublicKey
    private let key: SecKey

    init(components c: NIOSSHPrivateKey.RSAComponents) throws {
        self.publicKey = try RSAPublicKey(modulus: c.n, publicExponent: c.e)
        let der = RSAPublicKey.pkcs1Sequence([Data(), c.n, c.e, c.d, c.p, c.q, c.dP, c.dQ, c.qInv])
        let attributes: [CFString: Any] = [
            kSecAttrKeyType: kSecAttrKeyTypeRSA,
            kSecAttrKeyClass: kSecAttrKeyClassPrivate,
        ]
        var error: Unmanaged<CFError>?
        guard let key = SecKeyCreateWithData(der as CFData, attributes as CFDictionary, &error) else {
            throw NIOSSHRSAKeyError.invalidKey(error.map { "\($0.takeRetainedValue())" } ?? "unknown error")
        }
        self.key = key
    }

    func sign(_ message: Data) throws -> RSASignature {
        let algorithm = RSASignatureAlgorithm.sha512
        var error: Unmanaged<CFError>?
        guard
            let bytes = SecKeyCreateSignature(self.key, algorithm.secKeyAlgorithm, message as CFData, &error) as Data?
        else {
            throw NIOSSHRSAKeyError.signingFailed(error.map { "\($0.takeRetainedValue())" } ?? "unknown error")
        }
        return RSASignature(algorithm: algorithm, bytes: bytes)
    }
}

extension NIOSSHPrivateKey {
    /// PKCS#1 components as unsigned big-endian integers.
    public struct RSAComponents {
        public var n, e, d, p, q, dP, dQ, qInv: Data

        public init(n: Data, e: Data, d: Data, p: Data, q: Data, dP: Data, dQ: Data, qInv: Data) {
            self.n = n
            self.e = e
            self.d = d
            self.p = p
            self.q = q
            self.dP = dP
            self.dQ = dQ
            self.qInv = qInv
        }
    }

    public init(rsa components: RSAComponents) throws {
        self.init(rsaKey: try RSAPrivateKey(components: components))
    }
}

extension NIOSSHPublicKey {
    static let rsaPublicKeyPrefix = "ssh-rsa".utf8

    /// Name of the signature scheme used with this key in user authentication. It equals the key
    /// format name except for RSA, where both differ (RFC 8332).
    var signatureAlgorithmName: String.UTF8View {
        if case .rsa = self.backingKey { return RSASignatureAlgorithm.sha512.rawValue.utf8 }
        return self.keyPrefix
    }

    /// Whether a server presenting this key and signature honours the negotiated host key algorithm.
    func satisfies(negotiatedHostKeyAlgorithm algorithm: Substring, signature: NIOSSHSignature) -> Bool {
        if case .rsa = self.backingKey {
            guard case .rsa(let rsaSignature) = signature.backingSignature else { return false }
            return algorithm == rsaSignature.algorithm.rawValue
        }
        return self.keyPrefix.elementsEqual(algorithm.utf8)
    }
}

extension ByteBuffer {
    mutating func writeRSAPublicKey(_ key: RSAPublicKey) -> Int {
        self.writePositiveMPInt(key.publicExponent) + self.writePositiveMPInt(key.modulus)
    }

    mutating func readRSAPublicKey() throws -> NIOSSHPublicKey? {
        guard let e = self.readSSHString(), let n = self.readSSHString() else { return nil }
        let key = try RSAPublicKey(modulus: Data(n.readableBytesView), publicExponent: Data(e.readableBytesView))
        return NIOSSHPublicKey(backingKey: .rsa(key))
    }

    mutating func writeRSASignature(_ signature: RSASignature) -> Int {
        self.writeSSHString(signature.algorithm.rawValue.utf8) + self.writeSSHString(signature.bytes)
    }

    mutating func readRSASignature(_ algorithm: RSASignatureAlgorithm) -> NIOSSHSignature? {
        guard let bytes = self.readSSHString() else { return nil }
        return NIOSSHSignature(
            backingSignature: .rsa(RSASignature(algorithm: algorithm, bytes: Data(bytes.readableBytesView)))
        )
    }
}
