#if os(macOS)
import Foundation
import Testing

@testable import WaytermCore

/// The desktop app is tested with the same table.
@Test func storedPasswordOnlyAnswersPasswordPrompts() throws {
    let file = URL(filePath: #filePath).appending(path: "../../../../../tests/passwordPrompts.json").standardizedFileURL
    let table = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [[Any]])
    for row in table {
        let prompt = try #require(row[0] as? String)
        let username = row.count > 2 ? try #require(row[2] as? String) : "user"
        #expect(ServerPrompt(prompt).asksForPassword(of: username) == row[1] as? Bool, "\(row)")
    }
}

@Test func passwordPromptsAreRecognizedQuickly() {
    let start = ContinuousClock.now
    for part in ["'s ", "@", "(a@", "password for ", " ", "a's"] {
        for count in [15, 200_000] {
            #expect(!ServerPrompt(String(repeating: part, count: count)).asksForPassword(of: "user"))
        }
    }
    #expect(ContinuousClock.now - start < .seconds(10))
    // Nothing that long is a question for the password.
    #expect(!ServerPrompt("Password for user@" + String(repeating: "x", count: 200)).asksForPassword(of: "user"))
}

@Test func serverTextsCannotDisguiseThemselves() {
    #expect("\u{1b}[1;31mEins\u{1b}[0m\u{7}\r\nZw\u{202e}ei\u{200b}\r\tDrei\n".plain == "Eins\nZwei\n\tDrei")
    let prompt = ServerPrompt("Hinweis\r\n" + String(repeating: "Co\u{2066}de", count: 40) + ": ")
    #expect(prompt.label == String(repeating: "Code", count: 25))
}

/// Runs `login-server.cjs`.
final class LoginServer {
    let port: Int
    private let process = Process()

    init(_ scenario: String) throws {
        let hostKey = TestServer.directory.appending(path: UUID().uuidString)
        _ = try TestServer.makeKey(type: "ed25519", at: hostKey)
        let script = URL(filePath: #filePath).deletingLastPathComponent().appending(path: "login-server.cjs")
        let pipe = Pipe()
        process.executableURL = URL(filePath: "/usr/bin/env")
        process.arguments = ["node", script.path, hostKey.path, scenario]
        process.standardOutput = pipe
        try process.run()
        let line = String(decoding: pipe.fileHandleForReading.availableData, as: UTF8.self)
        port = try #require(Int(line.trimmingCharacters(in: .whitespacesAndNewlines)), "npm install fehlt?")
    }

    deinit { process.terminate() }

    func stop() { process.terminate() }

    func endpoint(_ name: String = "Test", password: String? = "richtig", key: Bool = false) throws -> SSHEndpoint {
        SSHEndpoint(
            name: name, hostname: "127.0.0.1", port: port, username: "tester",
            privateKey: key ? try PrivateKeyFile.parse(PrivateKeyFile.generateEd25519(comment: "")) : nil,
            password: password)
    }
}

/// Plays the user: gives these answers one after the other and remembers the questions.
actor User {
    private(set) var questions: [LoginQuestion] = []
    private var answers: [[String]]
    private let delay: Duration
    private(set) var wasInterrupted = false

    init(_ answers: [String]..., delay: Duration = .zero) {
        self.answers = answers
        self.delay = delay
    }

    /// Without a prepared answer the question stays open.
    func answer(_ question: LoginQuestion) async throws -> [String] {
        questions.append(question)
        do { try await Task.sleep(for: answers.isEmpty ? .seconds(60) : delay) } catch { wasInterrupted = true }
        if answers.isEmpty { throw CancellationError() }
        return answers.removeFirst()
    }
}

@Suite(.timeLimit(.minutes(1))) struct LoginTests {
    static let password = #"{"prompts":["Password: "],"answers":["richtig"]}"#
    static let code = #"{"prompts":["Verification code: "],"answers":["123456"]}"#
    static func interactive(_ rounds: String..., wait: Int = 0) -> String {
        #"{"method":"keyboard-interactive","rounds":[\#(rounds.joined(separator: ","))],"wait":\#(wait)}"#
    }
    static let passwordAndCode = interactive(password, code, "{}")

    /// Logs in and returns the attempts the server has seen.
    func attempts(
        _ chain: [SSHEndpoint], _ user: User, neededUser: Bool = true, passwords: TypedPasswords = TypedPasswords(),
        times: LoginTimes = LoginTimes()
    ) async throws -> String {
        let connection = try await SSHConnection.connect(
            chain: chain, verifier: AcceptAll(), passwords: passwords, times: times
        ) { try await user.answer($0) }
        defer { connection.close() }
        #expect(connection.neededUser == neededUser)
        return try await run("", on: connection).output
    }

    /// Like the attempts of the app that the user has not started.
    func connectWithoutUser(
        _ chain: [SSHEndpoint], passwords: TypedPasswords = TypedPasswords(), times: LoginTimes = LoginTimes()
    ) async throws {
        try await SSHConnection.connect(chain: chain, verifier: AcceptAll(), passwords: passwords, times: times).close()
    }

    @Test func storedPassword() async throws {
        let user = User()
        let plain = try LoginServer(#"{"steps":[{"method":"password","password":"richtig"}]}"#)
        #expect(try await attempts([plain.endpoint()], user, neededUser: false) == #"[["password","richtig"]]"#)
        // PAM style: rounds without prompts around the password prompt, some with a notice.
        let notice = #"{"text":"Das Passwort läuft bald ab."}"#
        let pam = try LoginServer(#"{"steps":[\#(Self.interactive("{}", Self.password, notice))]}"#)
        #expect(
            try await attempts([pam.endpoint()], user, neededUser: false)
                == #"[["password","richtig"],["keyboard-interactive","richtig"]]"#)
        for server in [plain, pam] {
            // A wrong password is not repeated.
            await #expect(throws: SSHError.authenticationFailed) {
                try await attempts([server.endpoint(password: "falsch")], user)
            }
        }
        #expect(await user.questions.isEmpty)
    }

    @Test func codeAfterStoredPassword() async throws {
        let server = try LoginServer(#"{"steps":[\#(Self.passwordAndCode)]}"#), user = User(["123456"])
        #expect(
            try await attempts([server.endpoint()], user)
                == #"[["password","richtig"],["keyboard-interactive","richtig","123456"]]"#)
        #expect(await user.questions.map(\.prompts) == [[.init(label: "Verification code:", echo: false)]])
        #expect(await user.questions[0].hint == nil)
        // What has worked comes first: the password method alone never succeeds here.
        #expect(
            try await attempts([server.endpoint()], User(["123456"]))
                == #"[["keyboard-interactive","richtig","123456"]]"#)
    }

    @Test func rejectedCodeIsAskedAgain() async throws {
        let server = try LoginServer(#"{"steps":[\#(Self.passwordAndCode)]}"#), user = User(["1"], ["2"], ["123456"])
        #expect(
            try await attempts([server.endpoint()], user)
                == #"[["password","richtig"],["keyboard-interactive","richtig","1"],["keyboard-interactive","richtig","2"],["keyboard-interactive","richtig","123456"]]"#)
        // The saved password may be the wrong one, so the user has to know where to change it.
        #expect(await user.questions.map { $0.hint?.contains("Host-Liste unter „Bearbeiten“") } == [nil, true, true])
    }

    @Test func serverHangsUpAfterTooManyWrongCodes() async throws {
        let server = try LoginServer(#"{"steps":[\#(Self.interactive(Self.code))],"tries":2}"#)
        let target = try server.endpoint(password: nil)
        await #expect(throws: SSHError.authenticationFailed) { try await attempts([target], User(["1"], ["2"])) }
        // This jump host closes its channel while Wayterm does the same.
        let jump = try LoginServer(#"{"steps":[{"method":"password","password":"richtig"}]}"#)
        for _ in 1...10 {
            await #expect(throws: SSHError.authenticationFailed) {
                try await attempts([jump.endpoint("Jump"), target], User(["1"], ["2"]))
            }
        }
    }

    @Test func noTryIsWastedOnAPasswordThatIsNotStored() async throws {
        let server = try LoginServer(#"{"steps":[{"method":"password","password":"richtig"}],"tries":1}"#)
        #expect(
            try await attempts([server.endpoint(password: nil)], User(["richtig"]), neededUser: false)
                == #"[["password","richtig"]]"#)
    }

    @Test func codeAfterKey() async throws {
        let server = try LoginServer(#"{"steps":[{"method":"publickey"},\#(Self.interactive(Self.code))]}"#)
        let user = User(["falsch"], ["123456"])
        #expect(
            try await attempts([server.endpoint(password: nil, key: true)], user)
                == #"[["publickey"],["keyboard-interactive","falsch"],["keyboard-interactive","123456"]]"#)
        #expect(await user.questions.map(\.hint) == [nil, "Der Server hat die Eingabe abgelehnt."])
    }

    @Test func keyAfterCode() async throws {
        let server = try LoginServer(#"{"steps":[\#(Self.interactive(Self.code)),{"method":"publickey"}]}"#)
        #expect(
            try await attempts([server.endpoint(password: nil, key: true)], User(["123456"]))
                == #"[["publickey"],["keyboard-interactive","123456"],["publickey"]]"#)
    }

    /// The account password as second step, and instead of a key that the server does not know.
    @Test func passwordThatIsNotStored() async throws {
        let password = #"{"method":"password","password":"richtig"}"#
        let both = try LoginServer(#"{"steps":[{"method":"publickey"},\#(password)]}"#), user = User(["falsch"], ["richtig"])
        #expect(
            try await attempts([both.endpoint(password: nil, key: true)], user, neededUser: false)
                == #"[["publickey"],["password","falsch"],["password","richtig"]]"#)
        #expect(await user.questions.map(\.hint) == [nil, "Der Server hat die Eingabe abgelehnt."])

        let unknownKey = try LoginServer(#"{"steps":[\#(password)]}"#), other = User(["richtig"])
        _ = try await attempts([unknownKey.endpoint(password: nil, key: true)], other, neededUser: false)
        #expect(await other.questions.map(\.hint) == ["Der Server hat den SSH-Schlüssel abgelehnt."])
    }

    @Test func typedPasswordIsRememberedButNoCode() async throws {
        let scenario = #"{"steps":[\#(Self.passwordAndCode)]}"#, passwords = TypedPasswords()
        let server = try LoginServer(scenario), other = try LoginServer(scenario)
        let endpoint = try server.endpoint(password: nil), user = User(["richtig"], ["123456"], ["1"], ["123456"])
        #expect(
            try await attempts([endpoint], user, passwords: passwords)
                == #"[["keyboard-interactive","richtig","123456"]]"#)
        // It has worked, so only the code can be wrong.
        #expect(
            try await attempts([endpoint], user, passwords: passwords)
                == #"[["keyboard-interactive","richtig","1"],["keyboard-interactive","richtig","123456"]]"#)
        #expect(
            await user.questions.map { $0.prompts.map(\.label) }
                == [["Password:"], ["Verification code:"], ["Verification code:"], ["Verification code:"]])

        // It belongs to this server only.
        let someone = User(["richtig"], ["123456"])
        _ = try await attempts([other.endpoint(password: nil)], someone, passwords: passwords)
        #expect(await someone.questions.first?.prompts.map(\.label) == ["Password:"])
    }

    @Test func rejectedTypedPasswordIsForgotten() async throws {
        let server = try LoginServer(#"{"steps":[{"method":"password","password":"richtig"}]}"#)
        let endpoint = try server.endpoint(password: nil), passwords = TypedPasswords(), user = User(["richtig"])
        passwords[endpoint.login] = "alt"
        #expect(
            try await attempts([endpoint], user, neededUser: false, passwords: passwords)
                == #"[["password","alt"],["password","richtig"]]"#)
        try await connectWithoutUser([endpoint], passwords: passwords)

        passwords[endpoint.login] = "alt"
        await #expect(throws: SSHError.loginRequired) { try await connectWithoutUser([endpoint], passwords: passwords) }
        #expect(passwords.isEmpty)
    }

    @Test func onlyOpenPromptsOfARoundAreAsked() async throws {
        let round = #"{"name":"Zwei\u202e Faktoren","text":"Code aus der App\u0007","prompts":[{"prompt":"Token: ","echo":true},"Konto läuft bald ab\nPassword: ","PIN: "],"answers":["42","richtig","7"]}"#
        let notice = #"{"text":"Wartung am Freitag"}"#
        let server = try LoginServer(#"{"steps":[\#(Self.interactive(notice, round))]}"#), user = User(["42", "7"])
        _ = try await attempts([server.endpoint()], user)
        #expect(await user.questions.count == 1)
        let question = try #require(await user.questions.first)
        #expect(question.prompts == [.init(label: "Token:", echo: true), .init(label: "PIN:", echo: false)])
        #expect(question.text == "Wartung am Freitag\nZwei Faktoren\nCode aus der App\nToken:\nKonto läuft bald ab\nPIN:")
    }

    /// The second one wants something else, because the stored password has just been given.
    @Test func secondPasswordPromptIsAsked() async throws {
        let second = #"{"prompts":["Password: "],"answers":["123456"]}"#
        let server = try LoginServer(#"{"steps":[\#(Self.interactive(Self.password, second))]}"#)
        #expect(try await attempts([server.endpoint()], User(["123456"])).contains(#""richtig","123456""#))
    }

    @Test func jumpHostsAskForThemselves() async throws {
        let scenario = #"{"steps":[\#(Self.passwordAndCode)]}"#
        let jump = try LoginServer(scenario), target = try LoginServer(scenario)
        let chain = [try jump.endpoint("Jump"), try target.endpoint("Ziel")], user = User(["123456"], ["123456"])
        _ = try await attempts(chain, user)
        #expect(await user.questions.map(\.endpoint.name) == ["Jump", "Ziel"])

        await #expect(throws: SSHError.jumpHost("Jump", .loginRequired)) { try await connectWithoutUser(chain) }
        await #expect(throws: CancellationError.self) {
            try await SSHConnection.connect(chain: chain, verifier: AcceptAll()) { _ in throw CancellationError() }
        }
    }

    // MARK: Confirmation in an app

    @Test func slowServerHasWaitedForTheUser() async throws {
        let server = try LoginServer(#"{"steps":[\#(Self.interactive(Self.password, wait: 400))]}"#), user = User()
        var times = LoginTimes()
        times.person = .milliseconds(200)
        _ = try await attempts([server.endpoint()], user, neededUser: true, times: times)
        #expect(await user.questions.isEmpty)
    }

    @Test func textWithoutAQuestionIsShownUntilTheServerGoesOn() async throws {
        let text = #"{"text":"Bestätige die Zahl 42 in der App."}"#
        let server = try LoginServer(#"{"steps":[\#(Self.interactive(Self.password, text, wait: 500))]}"#), user = User()
        var times = LoginTimes()
        times.text = .milliseconds(100)
        _ = try await attempts([server.endpoint()], user, times: times)
        #expect(await user.questions.map(\.text) == ["Bestätige die Zahl 42 in der App."])
        #expect(await user.questions.first?.prompts == [])
        #expect(await user.wasInterrupted)

        await #expect(throws: SSHError.loginRequired) { try await connectWithoutUser([server.endpoint()], times: times) }
    }

    @Test func repeatedTextIsShownOnce() async throws {
        let text = #"{"text":"Bestätige die Zahl 42 in der App.","wait":60}"#, nothing = #"{"wait":60}"#
        let rounds = Self.interactive(Self.password, text, text, nothing, text, text)
        let server = try LoginServer(#"{"steps":[\#(rounds)]}"#), user = User()
        var times = LoginTimes()
        times.text = .milliseconds(100)
        _ = try await attempts([server.endpoint()], user, times: times)
        #expect(await user.questions.map(\.text) == ["Bestätige die Zahl 42 in der App."])
    }

    @Test func timeLimitIsOnlyForTheServer() async throws {
        var times = LoginTimes()
        times.answer = .milliseconds(700)
        let patient = try LoginServer(#"{"steps":[\#(Self.interactive(Self.code))]}"#)
        _ = try await attempts([patient.endpoint()], User(["123456"], delay: .seconds(1)), times: times)

        let unconfirmed = try LoginServer(#"{"steps":[\#(Self.interactive(Self.password, wait: 60_000))]}"#)
        await #expect(throws: SSHError.loginRequired) {
            try await attempts([unconfirmed.endpoint()], User(), times: times)
        }
    }

    // MARK: Withdrawn questions

    @Test(arguments: ["hangUp", "giveUp"])
    func serverDoesNotWait(how: String) async throws {
        let server = try LoginServer(#"{"steps":[\#(Self.interactive(Self.code))],"\#(how)":300}"#), user = User()
        let start = ContinuousClock.now
        let error = await #expect(throws: SSHError.self) {
            try await attempts([server.endpoint()], user)
        }
        #expect(error?.localizedDescription.contains("auf deine Eingabe gewartet") == true)
        #expect(ContinuousClock.now - start < .seconds(5))
        // The question has to disappear.
        try await Task.sleep(for: .milliseconds(100))
        #expect(await user.wasInterrupted)
    }

    @Test func closedTabWithdrawsTheQuestion() async throws {
        let server = try LoginServer(#"{"steps":[\#(Self.interactive(Self.code))]}"#), user = User()
        let endpoint = try server.endpoint()
        let task = Task {
            try await SSHConnection.connect(chain: [endpoint], verifier: AcceptAll()) { try await user.answer($0) }
        }
        while await user.questions.isEmpty { try await Task.sleep(for: .milliseconds(20)) }
        task.cancel()
        await #expect(throws: CancellationError.self) { try await task.value }
        try await Task.sleep(for: .milliseconds(100))
        #expect(await user.wasInterrupted)
    }
}
#endif
