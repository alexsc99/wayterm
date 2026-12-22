#if os(macOS)
import Foundation
import Testing

@testable import WaytermCore

/// Runs against an unprivileged OpenSSH server on 127.0.0.1 with keys created for the test.
final class TestServer {
    static let directory: URL = {
        let url = FileManager.default.temporaryDirectory.appending(path: "wayterm-tests-\(UUID().uuidString)")
        try! FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        return url
    }()

    let port: Int
    private let process = Process()

    /// - Parameters:
    ///   - hostKey: ssh-keygen type of the only host key.
    ///   - options: additional sshd_config lines.
    init(hostKey: String = "ed25519", authorized: [String], options: [String] = []) throws {
        let folder = Self.directory.appending(path: UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        _ = try Self.makeKey(type: hostKey, at: folder.appending(path: "host"))
        try authorized.joined(separator: "\n").write(
            to: folder.appending(path: "authorized"), atomically: true, encoding: .utf8)
        port = Int.random(in: 20000...48000)
        let config = """
            ListenAddress 127.0.0.1
            Port \(port)
            HostKey "\(folder.path)/host"
            AuthorizedKeysFile "\(folder.path)/authorized"
            PidFile none
            StrictModes no
            UsePAM no
            PasswordAuthentication no
            KbdInteractiveAuthentication no
            Subsystem sftp /usr/libexec/sftp-server
            \(options.joined(separator: "\n"))
            """
        let file = folder.appending(path: "config")
        try config.write(to: file, atomically: true, encoding: .utf8)
        process.executableURL = URL(filePath: "/usr/sbin/sshd")
        process.arguments = ["-D", "-e", "-f", file.path]
        process.standardError = FileHandle.nullDevice
        try process.run()
    }

    deinit { process.terminate() }

    static func run(_ tool: String, _ arguments: [String]) throws {
        let process = Process()
        process.executableURL = URL(filePath: tool)
        process.arguments = arguments
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        try process.run()
        process.waitUntilExit()
        try #require(process.terminationStatus == 0)
    }

    static func makeKey(
        type: String, bits: Int? = nil, passphrase: String = "", format: String? = nil, at url: URL? = nil
    ) throws -> (file: String, publicKey: String) {
        let url = url ?? directory.appending(path: UUID().uuidString)
        var arguments = ["-q", "-t", type, "-N", passphrase, "-C", "test", "-f", url.path]
        if let bits { arguments += ["-b", String(bits)] }
        if let format { arguments += ["-m", format] }
        try run("/usr/bin/ssh-keygen", arguments)
        return (
            try String(contentsOf: url, encoding: .utf8),
            try String(contentsOf: url.appendingPathExtension("pub"), encoding: .utf8)
        )
    }

    func endpoint(_ keyFile: String, passphrase: String? = nil) throws -> SSHEndpoint {
        SSHEndpoint(
            name: "Test", hostname: "127.0.0.1", port: port, username: NSUserName(),
            privateKey: try PrivateKeyFile.parse(keyFile, passphrase: passphrase))
    }
}

struct AcceptAll: HostKeyVerifier {
    var onKey: @Sendable (HostKey) -> Void = { _ in }
    func verify(_ key: HostKey, hostname: String, port: Int) async throws { onKey(key) }
}

struct RejectAll: HostKeyVerifier {
    func verify(_ key: HostKey, hostname: String, port: Int) async throws { throw SSHError.hostKeyRejected }
}

/// The server needs a moment until it listens.
func connect(_ chain: [SSHEndpoint], verifier: HostKeyVerifier = AcceptAll()) async throws -> SSHConnection {
    for _ in 0..<40 {
        do {
            return try await SSHConnection.connect(chain: chain, verifier: verifier)
        } catch SSHError.unreachable {
            try await Task.sleep(for: .milliseconds(50))
        }
    }
    return try await SSHConnection.connect(chain: chain, verifier: verifier)
}

/// Types a line into a shell and collects everything until the shell ends.
func run(_ line: String, on connection: SSHConnection) async throws -> (output: String, status: Int?) {
    let shell = try await connection.openShell(columns: 80, rows: 24)
    shell.resize(columns: 101, rows: 33)
    shell.write(Data("\(line)\n".utf8))
    var output = Data()
    for await chunk in shell.output {
        output.append(chunk)
        shell.consumed(chunk.count)
    }
    return (String(decoding: output, as: UTF8.self), shell.exitStatus)
}

@Suite struct ServerTests {
    @Test(
        arguments: [
            ("ed25519", nil, "", nil), ("ed25519", nil, "geheim", nil), ("ecdsa", 256, "", nil), ("ecdsa", 384, "", nil),
            ("ecdsa", 521, "geheim", nil), ("rsa", 3072, "", nil), ("rsa", 2048, "geheim", nil), ("rsa", 2048, "", "PEM"),
        ] as [(String, Int?, String, String?)])
    func keyLogin(type: String, bits: Int?, passphrase: String, format: String?) async throws {
        let key = try TestServer.makeKey(type: type, bits: bits, passphrase: passphrase, format: format)
        let parsed = try PrivateKeyFile.parse(key.file, passphrase: passphrase)
        #expect(key.publicKey.hasPrefix(parsed.publicKey + " "))
        let server = try TestServer(authorized: [key.publicKey])
        let connection = try await connect([server.endpoint(key.file, passphrase: passphrase)])
        let result = try await run("stty size; exit 7", on: connection)
        #expect(result.output.contains("33 101"))
        #expect(result.status == 7)
        connection.close()
    }

    @Test(arguments: ["ed25519", "ecdsa", "rsa"])
    func hostKeyFingerprintMatchesServer(type: String) async throws {
        let key = try TestServer.makeKey(type: "ed25519")
        let server = try TestServer(hostKey: type, authorized: [key.publicKey])
        nonisolated(unsafe) var seen: HostKey?
        let connection = try await connect([server.endpoint(key.file)], verifier: AcceptAll { seen = $0 })
        connection.close()
        #expect(seen?.fingerprint.hasPrefix("SHA256:") == true)
        #expect(seen?.algorithm == ["ed25519": "ssh-ed25519", "ecdsa": "ecdsa-sha2-nistp256", "rsa": "ssh-rsa"][type])
    }

    @Test func rsaHostKeyWithOnlySHA256() async throws {
        let key = try TestServer.makeKey(type: "ed25519")
        let server = try TestServer(
            hostKey: "rsa", authorized: [key.publicKey], options: ["HostKeyAlgorithms rsa-sha2-256"])
        try await connect([server.endpoint(key.file)]).close()
    }

    @Test func generatedKeyIsAcceptedByOpenSSH() async throws {
        let file = PrivateKeyFile.generateEd25519(comment: "iPhone")
        let parsed = try PrivateKeyFile.parse(file)
        #expect(parsed.comment == "iPhone")
        let url = TestServer.directory.appending(path: UUID().uuidString)
        try Data(file.utf8).write(to: url)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
        try TestServer.run("/usr/bin/ssh-keygen", ["-y", "-f", url.path])
        let server = try TestServer(authorized: [parsed.publicKey])
        try await connect([server.endpoint(file)]).close()
    }

    @Test func passphraseErrors() throws {
        let key = try TestServer.makeKey(type: "ed25519", passphrase: "geheim")
        #expect(throws: PrivateKeyError.passphraseRequired) { try PrivateKeyFile.parse(key.file) }
        #expect(throws: PrivateKeyError.wrongPassphrase) { try PrivateKeyFile.parse(key.file, passphrase: "falsch") }
        #expect(throws: PrivateKeyError.damaged) { try PrivateKeyFile.parse(key.publicKey) }
        #expect(throws: PrivateKeyError.puttyFormat) { try PrivateKeyFile.parse("PuTTY-User-Key-File-3: ssh-rsa") }
    }

    @Test func jumpHosts() async throws {
        let key = try TestServer.makeKey(type: "ed25519")
        let servers = try (0..<3).map { _ in try TestServer(authorized: [key.publicKey]) }
        let chain = try servers.map { try $0.endpoint(key.file) }
        // Wait until all of them listen, so that a failure below is not a race.
        for endpoint in chain { try await connect([endpoint]).close() }

        let connection = try await SSHConnection.connect(chain: chain, verifier: AcceptAll())
        #expect(try await run("exit 3", on: connection).status == 3)
        connection.close()

        var broken = chain
        broken[2].port = 1
        await #expect(throws: SSHError.self) { try await SSHConnection.connect(chain: broken, verifier: AcceptAll()) }
        broken = chain
        broken[0].username = "niemand-\(UUID().uuidString)"
        await #expect(throws: SSHError.jumpHost("Test", SSHError.authenticationFailed.localizedDescription)) {
            try await SSHConnection.connect(chain: broken, verifier: AcceptAll())
        }
    }

    @Test func rejections() async throws {
        let key = try TestServer.makeKey(type: "ed25519"), other = try TestServer.makeKey(type: "ed25519")
        let server = try TestServer(authorized: [key.publicKey])
        try await connect([server.endpoint(key.file)]).close()
        await #expect(throws: SSHError.authenticationFailed) { try await connect([server.endpoint(other.file)]) }
        await #expect(throws: SSHError.hostKeyRejected) {
            try await connect([server.endpoint(key.file)], verifier: RejectAll())
        }
        let old = try TestServer(authorized: [key.publicKey], options: ["Ciphers aes128-ctr"])
        await #expect(throws: SSHError.noCommonAlgorithm) { try await connect([old.endpoint(key.file)]) }

        var endpoint = try server.endpoint(key.file)
        endpoint.port = 1
        await #expect(throws: SSHError.unreachable("Verbindung zu 127.0.0.1:1 wurde abgelehnt.")) {
            try await SSHConnection.connect(chain: [endpoint], verifier: AcceptAll())
        }
        endpoint.hostname = "gibt-es-nicht.invalid"
        await #expect(throws: SSHError.unreachable("Host gibt-es-nicht.invalid wurde nicht gefunden (DNS).")) {
            try await SSHConnection.connect(chain: [endpoint], verifier: AcceptAll())
        }
    }

    @Test func cancellationWhileAskingForTheHostKey() async throws {
        struct Slow: HostKeyVerifier {
            func verify(_ key: HostKey, hostname: String, port: Int) async throws {
                try? await Task.sleep(for: .seconds(2))
            }
        }
        let key = try TestServer.makeKey(type: "ed25519")
        let server = try TestServer(authorized: [key.publicKey])
        let endpoint = try server.endpoint(key.file)
        try await connect([endpoint]).close()
        let task = Task { try await SSHConnection.connect(chain: [endpoint], verifier: Slow()) }
        try await Task.sleep(for: .milliseconds(300))
        let start = ContinuousClock.now
        task.cancel()
        await #expect(throws: CancellationError.self) { try await task.value }
        #expect(ContinuousClock.now - start < .seconds(1))
    }

    @Test func floodOfOutputIsComplete() async throws {
        let key = try TestServer.makeKey(type: "ed25519")
        let server = try TestServer(authorized: [key.publicKey])
        let connection = try await connect([server.endpoint(key.file)])
        let result = try await run("head -c 20000000 /dev/zero | tr '\\0' x; exit", on: connection)
        #expect(result.output.utf8.count { $0 == UInt8(ascii: "x") } >= 20_000_000)
        connection.close()
    }

    @Test func connectionLossEndsTheShell() async throws {
        let key = try TestServer.makeKey(type: "ed25519")
        let server = try TestServer(authorized: [key.publicKey])
        let connection = try await connect([server.endpoint(key.file)])
        let shell = try await connection.openShell(columns: 80, rows: 24)
        connection.close()
        for await chunk in shell.output { shell.consumed(chunk.count) }
        await connection.waitUntilClosed()
        #expect(shell.exitStatus == nil)
        await #expect(throws: SSHError.closed) { try await connection.openSFTP() }
    }

    @Test func fileTransfer() async throws {
        let key = try TestServer.makeKey(type: "ed25519")
        let server = try TestServer(authorized: [key.publicKey])
        let connection = try await connect([server.endpoint(key.file)])
        defer { connection.close() }
        let sftp = try await connection.openSFTP()
        #expect(try await sftp.realPath(".") == NSHomeDirectory())

        let root = TestServer.directory.appending(path: "sftp-\(UUID().uuidString)").path
        try await sftp.makeDirectory(root)
        let content = Data((0..<5_000_123).map { UInt8(truncatingIfNeeded: $0 &* 31 >> 3) })
        let source = TestServer.directory.appending(path: UUID().uuidString)
        try content.write(to: source)
        try await sftp.upload(source, to: root + "/größe & co.bin")
        #expect(try Data(contentsOf: URL(filePath: root + "/größe & co.bin")) == content)

        let copy = TestServer.directory.appending(path: UUID().uuidString)
        nonisolated(unsafe) var reported: UInt64 = 0
        try await sftp.download(root + "/größe & co.bin", to: copy) { reported = $0 }
        #expect(try Data(contentsOf: copy) == content)
        #expect(reported == UInt64(content.count))

        try await sftp.makeDirectory(root + "/ordner")
        try FileManager.default.createSymbolicLink(atPath: root + "/link", withDestinationPath: root + "/ordner")
        try FileManager.default.createSymbolicLink(atPath: root + "/tot", withDestinationPath: root + "/fehlt")
        try await sftp.rename(root + "/größe & co.bin", to: root + "/neu.bin")
        let files = Dictionary(uniqueKeysWithValues: try await sftp.list(root).map { ($0.name, $0) })
        #expect(Set(files.keys) == ["neu.bin", "ordner", "link", "tot"])
        #expect(files["neu.bin"]?.size == UInt64(content.count))
        #expect(files["ordner"]?.isDirectory == true && files["ordner"]?.isSymlink == false)
        #expect(files["link"]?.isDirectory == true && files["link"]?.isSymlink == true)
        #expect(files["tot"]?.isDirectory == false)

        // Removing a link must not touch the directory behind it.
        for name in ["link", "tot", "neu.bin", "ordner"] { try await sftp.remove(#require(files[name])) }
        #expect(try await sftp.list(root).isEmpty)
        await #expect(throws: SFTPError.self) { try await sftp.list(root + "/fehlt") }
        await #expect(throws: SFTPError.self) { try await sftp.download(root + "/fehlt", to: copy) }

        let empty = root + "/leer"
        FileManager.default.createFile(atPath: empty, contents: nil)
        try await sftp.download(empty, to: copy)
        #expect(try Data(contentsOf: copy).isEmpty)
    }

    @Test(arguments: ["password", "keyboard-interactive"])
    func passwordLogin(method: String) async throws {
        let hostKey = TestServer.directory.appending(path: UUID().uuidString)
        _ = try TestServer.makeKey(type: "ed25519", at: hostKey)
        let script = URL(filePath: #filePath).deletingLastPathComponent().appending(path: "password-server.cjs")
        let process = Process(), pipe = Pipe()
        process.executableURL = URL(filePath: "/usr/bin/env")
        process.arguments = ["node", script.path, hostKey.path, method]
        process.standardOutput = pipe
        try process.run()
        defer { process.terminate() }
        let line = String(decoding: pipe.fileHandleForReading.availableData, as: UTF8.self)
        let port = try #require(Int(line.trimmingCharacters(in: .whitespacesAndNewlines)), "npm install fehlt?")

        var endpoint = SSHEndpoint(
            name: "Test", hostname: "127.0.0.1", port: port, username: "tester", password: "richtig")
        let connection = try await connect([endpoint])
        #expect(try await run("", on: connection).output == "willkommen")
        connection.close()
        endpoint.password = "falsch"
        await #expect(throws: SSHError.authenticationFailed) { try await connect([endpoint]) }
    }
}
#endif
