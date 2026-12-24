#if os(macOS)
import Foundation
import Testing

@testable import WaytermCore
@testable import WaytermUI

/// Terminals and file browsers from the tap on a host to the lost connection, with the test in place of the alerts.
@MainActor
@Suite(.timeLimit(.minutes(1))) struct SessionTests {
    private let model = AppModel(
        store: AppStore(
            directory: TestServer.directory.appending(path: UUID().uuidString), secrets: InMemorySecretStore()))

    private func open(_ server: LoginServer, password: String? = "richtig") async throws -> TerminalSession {
        let host = SSHHost(label: "Test", hostname: "127.0.0.1", port: server.port, username: "tester")
        try model.store.save(host, password: password)
        model.openTerminal(host)
        try await acceptHostKey()
        return try #require(model.activeSession)
    }

    private func acceptHostKey() async throws {
        let answer = try await wait {
            if case .hostKey(_, let answer) = model.questions.current?.kind { answer } else { nil }
        }
        answer(true)
    }

    private func loginQuestion() async throws -> (question: LoginQuestion, answer: ([String]?) -> Void) {
        try await wait {
            if case .login(let question, let answer) = model.questions.current?.kind { (question, answer) } else { nil }
        }
    }

    private func wait(until state: TerminalSession.State, in session: TerminalSession) async throws {
        try await wait { session.state == state ? true : nil }
    }

    @discardableResult
    private func wait<Value>(for value: () -> Value?) async throws -> Value {
        let end = ContinuousClock.now + .seconds(5)
        while true {
            if let value = value() { return value }
            try #require(ContinuousClock.now < end, "Zeitüberschreitung")
            try await Task.sleep(for: .milliseconds(20))
        }
    }

    @Test func loginWithCodeIsNotRepeatedAutomatically() async throws {
        let server = try LoginServer(#"{"steps":[\#(LoginTests.passwordAndCode)]}"#)
        let session = try await open(server)
        let login = try await loginQuestion()
        #expect(login.question.message == "tester@127.0.0.1\n\nNachricht des Servers:\nVerification code:")
        login.answer(["123456"])
        try await wait(until: .connected, in: session)
        #expect(model.sharedConnection(to: session.host) === session.connection)

        session.send("drop", enter: false)
        try await wait { session.state != .connected ? true : nil }
        #expect(session.state == .failed(SSHError.loginRequired.localizedDescription))
        #expect(model.questions.current == nil)
        #expect(model.sharedConnection(to: session.host) == nil)
    }

    @Test func loginWithTheStoredPasswordIsRepeated() async throws {
        let server = try LoginServer(#"{"steps":[{"method":"password","password":"richtig"}]}"#)
        let session = try await open(server)
        try await wait(until: .connected, in: session)
        #expect(model.sharedConnection(to: session.host) == nil)
        try await loseConnection(session, until: .connected)
    }

    @Test func loginWithATypedPasswordIsRepeated() async throws {
        let server = try LoginServer(#"{"steps":[{"method":"password","password":"richtig"}]}"#)
        let session = try await open(server, password: nil)
        try await loginQuestion().answer(["richtig"])
        try await wait(until: .connected, in: session)
        try await loseConnection(session, until: .connected)
        // Outside of this terminal the password would have to be typed again.
        #expect(model.sharedConnection(to: session.host) === session.connection)
    }

    /// `state` is the result of the automatic attempt that follows.
    private func loseConnection(_ session: TerminalSession, until state: TerminalSession.State) async throws {
        session.send("drop", enter: false)
        try await wait(until: .reconnecting(attempt: 1), in: session)
        session.retryNow()
        try await wait(until: state, in: session)
        #expect(model.questions.current == nil)
    }

    /// The user has deleted the host key and later the password, so both would have to be asked for.
    @Test func automaticAttemptsDoNotAsk() async throws {
        let server = try LoginServer(#"{"steps":[{"method":"password","password":"richtig"}]}"#)
        let session = try await open(server)
        try await wait(until: .connected, in: session)
        model.store.forget(try #require(model.store.knownHosts.first))
        try await loseConnection(session, until: .failed(SSHError.hostKeyRejected.localizedDescription))

        session.connect()
        try await acceptHostKey()
        try await wait(until: .connected, in: session)
        try model.store.save(session.host, password: "")
        try await loseConnection(session, until: .failed(SSHError.loginRequired.localizedDescription))

        session.connect()
        try await loginQuestion().answer(nil)
        try await wait(until: .failed("Die Verbindung wurde abgebrochen."), in: session)
    }

    @Test func closingTheTabRemovesTheQuestion() async throws {
        let server = try LoginServer(#"{"steps":[\#(LoginTests.passwordAndCode)]}"#)
        let session = try await open(server)
        _ = try await loginQuestion()
        model.close(session)
        try await wait { model.questions.current == nil ? true : nil }
    }

    @Test func rejectedLoginAtAJumpHostIsFinal() {
        #expect(TerminalSession.isTemporary(SSHError.jumpHost("Jump", .timeout(""))))
        #expect(!TerminalSession.isTemporary(SSHError.jumpHost("Jump", .authenticationFailed)))
        #expect(!TerminalSession.isTemporary(SSHError.jumpHost("Jump", .loginRequired)))
        #expect(TerminalSession.isUnanswered(SSHError.jumpHost("Jump", .unanswered(""))))
    }

    /// Each of them may have sent a message to a phone, but once the network may be to blame.
    @Test(arguments: [#"{"method":"password","password":"richtig"}"#, LoginTests.interactive(LoginTests.password)])
    func loginWithoutAnAnswerIsRepeatedOnce(step: String) async throws {
        let server = try LoginServer(#"{"steps":[\#(step)],"mute":2}"#)
        let session = try await open(server)
        try await wait(until: .connected, in: session)
        session.send("drop", enter: false)
        for attempt in 1...2 {
            try await wait(until: .reconnecting(attempt: attempt), in: session)
            session.retryNow()
        }
        try await wait(until: .failed(SSHError.loginRequired.localizedDescription), in: session)
    }

    @Test func serverThatHangsUpRightAfterTheLoginIsReported() async throws {
        let server = try LoginServer(#"{"steps":[{"method":"password","password":"richtig"}],"noSession":true}"#)
        let session = try await open(server)
        try await wait(until: .failed(SSHError.closed.localizedDescription), in: session)
    }

    @Test func connectingAgainEndsTheFormerAttempt() async throws {
        let server = try LoginServer(#"{"steps":[{"method":"password","password":"richtig"}],"stuck":600}"#)
        let session = try await open(server)
        try await Task.sleep(for: .milliseconds(300))
        session.connect()
        try await wait(until: .connected, in: session)
        try await Task.sleep(for: .milliseconds(600))
        #expect(session.state == .connected && session.connection != nil)
    }

    // MARK: Order of the questions

    private func ask(_ name: String, in questions: ConnectionQuestions) -> Task<[String], Error> {
        let endpoint = SSHEndpoint(name: name, hostname: name, port: 22, username: "tester")
        let question = LoginQuestion(endpoint: endpoint, hint: nil, text: "", prompts: [.init(label: "Code:", echo: false)])
        return Task { try await questions.askLogin(question) }
    }

    private func shown(in questions: ConnectionQuestions) -> (name: String, answer: ([String]?) -> Void)? {
        if case .login(let question, let answer) = questions.current?.kind { (question.endpoint.name, answer) } else { nil }
    }

    @Test func questionsWaitUntilNobodyTypes() async throws {
        let questions = ConnectionQuestions(), others = ConnectionQuestions()
        questions.terminalGotInput()
        let answer = ask("a", in: questions), other = ask("b", in: others)
        try await wait {
            questions.terminalGotInput()
            return others.current
        }
        #expect(questions.current == nil)
        other.cancel()
        try await wait { shown(in: questions) }.answer(["1"])
        #expect(try await answer.value == ["1"])
    }

    @Test func serverWithAnAnswerGoesOnFirst() async throws {
        let questions = ConnectionQuestions()
        var answers = [ask("a", in: questions), ask("b", in: questions)]
        let first = try await wait { shown(in: questions) }
        #expect(first.name == "a")
        first.answer(["1"])
        _ = try await answers[0].value
        answers.append(ask("a", in: questions))
        for name in ["a", "b"] {
            let next = try await wait { shown(in: questions) }
            #expect(next.name == name)
            next.answer(["2"])
            try await wait { shown(in: questions)?.name != name ? true : nil }
        }
    }

    // MARK: File browser

    @Test func fileBrowserKeepsTheConnectionOfTheTerminal() async throws {
        let key = try TestServer.makeKey(type: "ed25519")
        let server = try TestServer(authorized: [key.publicKey])
        let connection = try await connect([server.endpoint(key.file)])
        // A login of its own would fail.
        let connector = model.connector(for: SSHHost(hostname: "127.0.0.1", port: 1))
        let browser = FileBrowser(connector: connector, sharing: connection, startPath: "/")
        await browser.start()
        connection.close()
        connection.close()
        await browser.open("/usr")
        #expect(browser.path == "/usr")

        browser.stop()
        try await wait { connection.isActive ? nil : true }
    }

    @Test func fileBrowserShowsErrorsWithoutAnotherLogin() async throws {
        let server = try LoginServer(#"{"steps":[\#(LoginTests.passwordAndCode)]}"#)
        let session = try await open(server)
        try await loginQuestion().answer(["123456"])
        try await wait(until: .connected, in: session)
        let browser = FileBrowser(connector: session.connector, sharing: session.connection)
        // The test server never offers SFTP.
        await browser.start()
        #expect(browser.connectionError == "Der Server bietet kein SFTP an.")
        #expect(session.state == .connected)
    }

    /// The connection of the terminal gives no other channel, or it is gone.
    @Test(arguments: [false, true]) func fileBrowserLogsInIfThatHelps(isLost: Bool) async throws {
        let server = try LoginServer(#"{"steps":[\#(LoginTests.passwordAndCode)],"sessions":1}"#)
        let session = try await open(server)
        try await loginQuestion().answer(["123456"])
        try await wait(until: .connected, in: session)
        let browser = FileBrowser(connector: session.connector, sharing: session.connection)
        if isLost {
            session.send("drop", enter: false)
            try await wait { session.state != .connected ? true : nil }
        }
        let started = Task { await browser.start() }
        try await loginQuestion().answer(["123456"])
        await started.value
        #expect(browser.connectionError == "Der Server bietet kein SFTP an.")
    }
}
#endif
