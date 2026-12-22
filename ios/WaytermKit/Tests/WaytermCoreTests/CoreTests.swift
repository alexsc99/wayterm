import Foundation
import Testing

@testable import WaytermCore

@Suite struct SnippetTests {
    @Test func variablesKeepOrderAndFirstDefault() {
        let command = "ssh {{user}}@{{host:example.org}} -p {{ port : 22 }} {{user:root}}"
        #expect(
            SnippetTemplate.variables(in: command) == [
                .init(name: "user", defaultValue: "root"), .init(name: "host", defaultValue: "example.org"),
                .init(name: "port", defaultValue: "22"),
            ])
        #expect(SnippetTemplate.fill(command, values: ["user": "me"]) == "ssh me@example.org -p 22 me")
    }

    @Test func dockerTemplatesStayLiteral() {
        let command = #"docker ps --format "{{.Names}}""#
        #expect(SnippetTemplate.variables(in: command).isEmpty)
        #expect(SnippetTemplate.fill(command, values: [:]) == command)
    }
}

@Suite struct RemotePathTests {
    @Test func resolvesUserInput() {
        func resolve(_ input: String) -> String { RemotePath.resolve(input, in: "/var/log", home: "/home/me") }
        #expect(resolve("/opt") == "/opt")
        #expect(resolve("~") == "/home/me")
        #expect(resolve("~/logs") == "/home/me/logs")
        #expect(resolve("nginx") == "/var/log/nginx")
        #expect(resolve("  ") == "/var/log")
    }

    @Test func parentAndName() {
        #expect(RemotePath.parent("/var/log") == "/var")
        #expect(RemotePath.parent("/var") == "/")
        #expect(RemotePath.parent("/") == "/")
        #expect(RemotePath.name("/var/log") == "log")
        #expect(RemotePath.join("/", "etc") == "/etc")
    }
}

@Suite struct BigEndianTests {
    @Test func remainderMatchesIntegerArithmetic() throws {
        for (value, modulus) in [(1_000_003, 10_007), (5, 65_537), (123_456_789_012, 999_983), (999_982, 999_983)] {
            func bytes(_ v: Int) -> Data { withUnsafeBytes(of: UInt64(v).bigEndian) { Data($0) } }
            let result = try BigEndian.remainder(bytes(value), moduloPredecessorOf: bytes(modulus))
            #expect(result.reduce(0) { $0 << 8 | Int($1) } == value % (modulus - 1))
        }
    }
}

@MainActor
@Suite struct AppStoreTests {
    let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    let secrets = InMemorySecretStore()

    func makeStore() -> AppStore { AppStore(directory: directory, secrets: secrets) }

    @Test func hostsSurviveRestartWithoutPasswordOnDisk() async throws {
        let host = SSHHost(label: "Web", hostname: "web.example", username: "me")
        try makeStore().save(host, password: "geheim-123")
        let reloaded = makeStore()
        #expect(reloaded.hosts.map(\.id) == [host.id])
        #expect(try await reloaded.endpoints(for: host).first?.password == "geheim-123")
        let file = try String(contentsOf: directory.appending(path: "hosts.json"), encoding: .utf8)
        #expect(!file.contains("geheim-123"))

        try reloaded.delete(host)
        #expect(try reloaded.password(host) == nil)
    }

    @Test func damagedFileIsNotOverwritten() throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let file = directory.appending(path: "hosts.json")
        try Data("{kaputt".utf8).write(to: file)
        let store = makeStore()
        #expect(store.storageError != nil)
        try store.save(SSHHost(hostname: "a", username: "b"), password: nil)
        #expect(try String(contentsOf: file, encoding: .utf8) == "{kaputt")
    }

    @Test func desktopImportLinksKeysByFileName() async throws {
        let json = """
            [{"id":"1","label":"A","hostname":"a","port":2222,"username":"u","authType":"key",
              "keyPath":"/Users/x/.ssh/id_work","createdAt":1700000000000},
             {"id":"2","label":"B","hostname":"b","port":22,"username":"u","authType":"password",
              "password":"enc:v1:AAAA","jumpHostId":"1","createdAt":1700000000000}]
            """
        let store = makeStore()
        #expect(try store.importDesktopHosts(Data(json.utf8)) == (2, 0))
        #expect(try store.importDesktopHosts(Data(json.utf8)) == (0, 2))
        #expect(!store.hasPassword(store.hosts[1]))
        await #expect(throws: SSHError.missingKey) { try await store.endpoints(for: store.hosts[0]) }

        let key = try await store.addKey(
            name: "id_work", file: PrivateKeyFile.generateEd25519(comment: "test"), passphrase: nil)
        #expect(store.hosts[0].keyId == key.id)
        #expect(try await store.endpoints(for: store.hosts[1]).map(\.hostname) == ["a", "b"])
        #expect(throws: ImportError.notAHostFile) { try store.importDesktopHosts(Data("{}".utf8)) }
    }

    @Test func jumpHostLoopIsDetected() async throws {
        let store = makeStore()
        try store.save(SSHHost(id: "1", hostname: "a", username: "u", jumpHostId: "2"), password: "x")
        try store.save(SSHHost(id: "2", hostname: "b", username: "u", jumpHostId: "1"), password: "x")
        await #expect(throws: SSHError.jumpHostLoop) { try await store.endpoints(for: store.hosts[0]) }
    }

    @Test func changedHostKeyIsRejectedWithoutAsking() async throws {
        let store = makeStore()
        var questions = 0
        let policy = HostKeyPolicy(store: store) { _ in
            questions += 1
            return true
        }
        let key = HostKey(algorithm: "ssh-ed25519", fingerprint: "SHA256:a")
        try await policy.verify(key, hostname: "Web", port: 22)
        try await policy.verify(key, hostname: "web", port: 22)
        #expect(questions == 1)
        await #expect(throws: SSHError.self) {
            try await policy.verify(HostKey(algorithm: "ssh-ed25519", fingerprint: "SHA256:b"), hostname: "web", port: 22)
        }
        #expect(questions == 1)
    }
}
