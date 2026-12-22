import CBcryptPBKDF
import CommonCrypto
import CryptoKit
import Foundation
import NIOSSH

public enum PrivateKeyError: LocalizedError, Equatable {
    case passphraseRequired
    case wrongPassphrase
    case puttyFormat
    case unsupported(String)
    case damaged

    public var errorDescription: String? {
        switch self {
        case .passphraseRequired: "Der Schlüssel ist mit einer Passphrase geschützt."
        case .wrongPassphrase: "Die Passphrase ist falsch."
        case .puttyFormat:
            "PuTTY-Schlüssel (PPK) werden nicht unterstützt. Exportiere ihn in PuTTYgen über „Conversions → Export OpenSSH key“."
        case .unsupported(let type):
            "Dieses Schlüsselformat wird nicht unterstützt (\(type)). „ssh-keygen -p -f <Datei>“ wandelt ältere Schlüssel in das OpenSSH-Format um."
        case .damaged: "Die Datei ist kein gültiger privater Schlüssel."
        }
    }
}

/// A usable private key together with what is shown about it.
public struct ParsedPrivateKey: Sendable {
    public let key: NIOSSHPrivateKey
    public let comment: String

    public var publicKey: String { String(openSSHPublicKey: key.publicKey) }
    public var algorithm: String { String(publicKey.prefix { $0 != " " }) }
    public var fingerprint: String { HostKey(key.publicKey).fingerprint }
}

/// Reads OpenSSH private keys (Ed25519, ECDSA, RSA; with or without passphrase) and unencrypted
/// PKCS#1 RSA keys, and creates new Ed25519 keys.
public enum PrivateKeyFile {
    private static let magic = Data("openssh-key-v1\0".utf8)
    /// ssh-keygen uses 16 to 24 rounds; the limit keeps a crafted file from blocking the app.
    private static let maximumKDFRounds: UInt32 = 1024

    public static func parse(_ text: String, passphrase: String? = nil) throws -> ParsedPrivateKey {
        if text.contains("PuTTY-User-Key-File-") { throw PrivateKeyError.puttyFormat }
        guard let begin = text.firstMatch(of: /-----BEGIN ([A-Z0-9 ]+)-----/) else { throw PrivateKeyError.damaged }
        let type = String(begin.output.1)
        guard let end = text.range(of: "-----END \(type)-----"), begin.range.upperBound <= end.lowerBound else {
            throw PrivateKeyError.damaged
        }
        let body = text[begin.range.upperBound..<end.lowerBound]
        if body.contains("Proc-Type:") { throw PrivateKeyError.unsupported("verschlüsseltes PEM") }
        guard let data = Data(base64Encoded: body.filter { !$0.isWhitespace }) else { throw PrivateKeyError.damaged }

        switch type {
        case "OPENSSH PRIVATE KEY": return try parseOpenSSH(data, passphrase: passphrase)
        case "RSA PRIVATE KEY": return ParsedPrivateKey(key: try parsePKCS1(data), comment: "")
        default: throw PrivateKeyError.unsupported(type)
        }
    }

    /// Creates an Ed25519 key and returns it as unencrypted OpenSSH file.
    public static func generateEd25519(comment: String) -> String {
        let key = Curve25519.Signing.PrivateKey()
        let publicBytes = key.publicKey.rawRepresentation
        var publicBlob = SSHWriter()
        publicBlob.string("ssh-ed25519")
        publicBlob.string(publicBytes)

        var secret = SSHWriter()
        let check = UInt32.random(in: .min ... .max)
        secret.uint32(check)
        secret.uint32(check)
        secret.string("ssh-ed25519")
        secret.string(publicBytes)
        secret.string(key.rawRepresentation + publicBytes)
        secret.string(comment)
        for pad in 1...8 where secret.data.count % 8 != 0 { secret.data.append(UInt8(pad)) }

        var file = SSHWriter(data: magic)
        file.string("none")
        file.string("none")
        file.string(Data())
        file.uint32(1)
        file.string(publicBlob.data)
        file.string(secret.data)
        let base64 = file.data.base64EncodedString(options: [.lineLength76Characters, .endLineWithLineFeed])
        return "-----BEGIN OPENSSH PRIVATE KEY-----\n\(base64)\n-----END OPENSSH PRIVATE KEY-----\n"
    }

    // MARK: OpenSSH format (PROTOCOL.key)

    private static func parseOpenSSH(_ data: Data, passphrase: String?) throws -> ParsedPrivateKey {
        guard data.starts(with: magic) else { throw PrivateKeyError.damaged }
        var reader = SSHReader(data.dropFirst(magic.count))
        let cipher = try reader.text()
        let kdf = try reader.text()
        let kdfOptions = try reader.string()
        guard try reader.uint32() == 1 else { throw PrivateKeyError.unsupported("mehrere Schlüssel in einer Datei") }
        _ = try reader.string()  // public key
        var secret = try reader.string()

        let encrypted = cipher != "none"
        if encrypted {
            guard let passphrase, !passphrase.isEmpty else { throw PrivateKeyError.passphraseRequired }
            guard kdf == "bcrypt" else { throw PrivateKeyError.unsupported(kdf) }
            secret = try decrypt(secret, cipher: cipher, kdfOptions: kdfOptions, passphrase: passphrase)
        }

        var body = SSHReader(secret)
        guard let first = try? body.uint32(), let second = try? body.uint32(), first == second else {
            throw encrypted ? PrivateKeyError.wrongPassphrase : PrivateKeyError.damaged
        }
        let type = try body.text()
        let key: NIOSSHPrivateKey
        do {
            switch type {
            case "ssh-ed25519":
                _ = try body.string()
                key = .init(ed25519Key: try .init(rawRepresentation: try body.string().prefix(32)))
            case "ecdsa-sha2-nistp256":
                key = .init(p256Key: try .init(rawRepresentation: try body.ecdsaScalar(size: 32)))
            case "ecdsa-sha2-nistp384":
                key = .init(p384Key: try .init(rawRepresentation: try body.ecdsaScalar(size: 48)))
            case "ecdsa-sha2-nistp521":
                key = .init(p521Key: try .init(rawRepresentation: try body.ecdsaScalar(size: 66)))
            case "ssh-rsa":
                let n = try body.string(), e = try body.string(), d = try body.string()
                let qInv = try body.string(), p = try body.string(), q = try body.string()
                key = try .init(rsa: .init(
                    n: n, e: e, d: d, p: p, q: q,
                    dP: BigEndian.remainder(d, moduloPredecessorOf: p),
                    dQ: BigEndian.remainder(d, moduloPredecessorOf: q),
                    qInv: qInv))
            default:
                throw PrivateKeyError.unsupported(type)
            }
        } catch let error as PrivateKeyError {
            throw error
        } catch {
            throw PrivateKeyError.damaged
        }
        return ParsedPrivateKey(key: key, comment: (try? body.text()) ?? "")
    }

    private static func decrypt(_ data: Data, cipher: String, kdfOptions: Data, passphrase: String) throws -> Data {
        guard cipher == "aes256-ctr" || cipher == "aes256-cbc" else { throw PrivateKeyError.unsupported(cipher) }
        var options = SSHReader(kdfOptions)
        let salt = try options.string()
        let rounds = try options.uint32()
        guard (1...maximumKDFRounds).contains(rounds), data.count % kCCBlockSizeAES128 == 0 else {
            throw PrivateKeyError.damaged
        }

        var derived = [UInt8](repeating: 0, count: kCCKeySizeAES256 + kCCBlockSizeAES128)
        defer { derived.withUnsafeMutableBytes { _ = memset_s($0.baseAddress, $0.count, 0, $0.count) } }
        let secret = Array(passphrase.utf8CString.dropLast())
        guard bcrypt_pbkdf(secret, secret.count, Array(salt), salt.count, &derived, derived.count, rounds) == 0 else {
            throw PrivateKeyError.damaged
        }

        var cryptor: CCCryptorRef?
        let mode = CCMode(cipher == "aes256-ctr" ? kCCModeCTR : kCCModeCBC)
        let key = derived[..<kCCKeySizeAES256], iv = derived[kCCKeySizeAES256...]
        guard CCCryptorCreateWithMode(
            CCOperation(kCCDecrypt), mode, CCAlgorithm(kCCAlgorithmAES), CCPadding(ccNoPadding),
            Array(iv), Array(key), kCCKeySizeAES256, nil, 0, 0, CCModeOptions(kCCModeOptionCTR_BE), &cryptor
        ) == kCCSuccess else { throw PrivateKeyError.damaged }
        defer { CCCryptorRelease(cryptor) }

        var output = [UInt8](repeating: 0, count: data.count)
        var written = 0
        guard CCCryptorUpdate(cryptor, Array(data), data.count, &output, output.count, &written) == kCCSuccess,
            written == data.count
        else { throw PrivateKeyError.damaged }
        return Data(output)
    }

    // MARK: PKCS#1

    private static func parsePKCS1(_ der: Data) throws -> NIOSSHPrivateKey {
        var outer = DERReader(der)
        var body = DERReader(try outer.element(tag: 0x30))
        guard try body.element(tag: 0x02).allSatisfy({ $0 == 0 }) else { throw PrivateKeyError.unsupported("RSA") }
        let v = try (0..<8).map { _ in try body.element(tag: 0x02) }
        do {
            return try .init(rsa: .init(n: v[0], e: v[1], d: v[2], p: v[3], q: v[4], dP: v[5], dQ: v[6], qInv: v[7]))
        } catch {
            throw PrivateKeyError.damaged
        }
    }
}

// MARK: - Encoding helpers

struct SSHReader {
    private var data: Data

    init(_ data: Data) { self.data = Data(data) }

    mutating func uint32() throws -> UInt32 {
        guard data.count >= 4 else { throw PrivateKeyError.damaged }
        let value = data.prefix(4).reduce(UInt32(0)) { $0 << 8 | UInt32($1) }
        data = Data(data.dropFirst(4))
        return value
    }

    mutating func string() throws -> Data {
        let length = Int(try uint32())
        guard length <= data.count else { throw PrivateKeyError.damaged }
        let value = Data(data.prefix(length))
        data = Data(data.dropFirst(length))
        return value
    }

    mutating func text() throws -> String { String(decoding: try string(), as: UTF8.self) }

    /// Skips curve name and public point and returns the private scalar with a fixed width.
    mutating func ecdsaScalar(size: Int) throws -> Data {
        _ = try string()
        _ = try string()
        let scalar = try string().drop { $0 == 0 }
        guard scalar.count <= size else { throw PrivateKeyError.damaged }
        return Data(count: size - scalar.count) + scalar
    }
}

struct SSHWriter {
    var data = Data()

    mutating func uint32(_ value: UInt32) { withUnsafeBytes(of: value.bigEndian) { data.append(contentsOf: $0) } }

    mutating func string(_ value: Data) {
        uint32(UInt32(value.count))
        data.append(value)
    }

    mutating func string(_ value: String) { string(Data(value.utf8)) }
}

private struct DERReader {
    private var data: Data

    init(_ data: Data) { self.data = Data(data) }

    mutating func element(tag: UInt8) throws -> Data {
        guard data.count >= 2, data[0] == tag else { throw PrivateKeyError.damaged }
        var length = Int(data[1]), header = 2
        if length & 0x80 != 0 {
            let count = length & 0x7f
            guard (1...3).contains(count), data.count >= 2 + count else { throw PrivateKeyError.damaged }
            length = data[2..<2 + count].reduce(0) { $0 << 8 | Int($1) }
            header += count
        }
        guard data.count >= header + length else { throw PrivateKeyError.damaged }
        let value = Data(data[header..<header + length])
        data = Data(data.dropFirst(header + length))
        return value
    }
}

/// The OpenSSH format omits the CRT exponents that Apple's RSA implementation requires.
enum BigEndian {
    /// `value mod (modulus - 1)` for an odd modulus, as binary long division.
    static func remainder(_ value: Data, moduloPredecessorOf modulus: Data) throws -> Data {
        var divisor = [UInt8](modulus.drop { $0 == 0 })
        guard let last = divisor.last, last & 1 == 1, divisor.count > 1 else { throw PrivateKeyError.damaged }
        divisor[divisor.count - 1] = last - 1
        divisor.insert(0, at: 0)  // room for the shift below

        var rest = [UInt8](repeating: 0, count: divisor.count)
        for byte in value {
            for bit in (0..<8).reversed() {
                var carry = (byte >> bit) & 1
                for i in rest.indices.reversed() {
                    let next = rest[i] >> 7
                    rest[i] = rest[i] << 1 | carry
                    carry = next
                }
                guard !rest.lexicographicallyPrecedes(divisor) else { continue }
                var borrow = 0
                for i in rest.indices.reversed() {
                    let difference = Int(rest[i]) - Int(divisor[i]) - borrow
                    borrow = difference < 0 ? 1 : 0
                    rest[i] = UInt8(truncatingIfNeeded: difference)
                }
            }
        }
        return Data(rest.drop { $0 == 0 })
    }
}
