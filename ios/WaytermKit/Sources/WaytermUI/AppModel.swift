import Foundation
import Observation
import SwiftUI
import WaytermCore

/// State shared by all screens: the stored data, open terminals and questions of running connections.
@MainActor
@Observable
final class AppModel {
    let store: AppStore
    private(set) var sessions: [TerminalSession] = []
    var activeSessionId: UUID?
    var isTerminalVisible = false
    /// Host whose files are shown from the host list.
    var filesHost: SSHHost?
    let questions = ConnectionQuestions()

    init(store: AppStore) {
        self.store = store
    }

    var activeSession: TerminalSession? { sessions.first { $0.id == activeSessionId } }

    func connector(for host: SSHHost) -> HostConnector {
        HostConnector(host: host, store: store, questions: questions)
    }

    /// Connection of an open terminal, if a new one would ask the user again.
    func sharedConnection(to host: SSHHost) -> SSHConnection? {
        sessions.first { session in
            guard session.host == host, let connection = session.connection else { return false }
            return connection.neededUser || !session.connector.passwords.isEmpty
        }?.connection
    }

    func openTerminal(_ host: SSHHost) {
        let session = TerminalSession(connector: connector(for: host), settings: { [store] in store.settings })
        sessions.append(session)
        show(session)
        session.connect()
    }

    func show(_ session: TerminalSession) {
        activeSessionId = session.id
        isTerminalVisible = true
    }

    func close(_ session: TerminalSession) {
        session.close()
        guard let index = sessions.firstIndex(where: { $0.id == session.id }) else { return }
        sessions.remove(at: index)
        if activeSessionId == session.id {
            activeSessionId = sessions.indices.contains(index) ? sessions[index].id : sessions.last?.id
        }
        if sessions.isEmpty { isTerminalVisible = false }
    }

    func applySettings() {
        for session in sessions { session.applySettings() }
    }

    func appBecameActive() {
        for session in sessions { session.retryNow() }
    }
}

/// Opens connections to a host with the stored credentials and asks for everything else.
@MainActor
struct HostConnector {
    let host: SSHHost
    let store: AppStore
    let questions: ConnectionQuestions
    /// Typed for this terminal or file browser, so that it can connect again without asking.
    let passwords = TypedPasswords()

    /// - Parameter asking: false for attempts that the user has not started. They fail instead of asking.
    func connect(asking: Bool = true) async throws -> SSHConnection {
        // The host may have been edited since the terminal was opened.
        let chain = try await store.endpoints(for: store.host(host.id) ?? host)
        let policy = HostKeyPolicy(store: store) { [questions] in asking ? await questions.askHostKey($0) : false }
        return try await SSHConnection.connect(chain: chain, verifier: policy, passwords: passwords) { [questions] in
            guard asking else { throw SSHError.loginRequired }
            return try await questions.askLogin($0)
        }
    }
}

/// Questions of running connection attempts, answered one after the other in alerts.
@MainActor
@Observable
final class ConnectionQuestions {
    enum Kind {
        case hostKey(HostKeyPolicy.Question, (Bool) -> Void)
        case login(LoginQuestion, ([String]?) -> Void)
    }

    struct Question: Identifiable {
        let id = UUID()
        let kind: Kind

        /// Account and server that ask for something.
        var login: String? {
            if case .login(let question, _) = kind { question.endpoint.login } else { nil }
        }
    }

    private var queue: [Question] = []
    private(set) var current: Question?

    func askHostKey(_ question: HostKeyPolicy.Question) async -> Bool {
        await ask(cancelled: false) { .hostKey(question, $0) }
    }

    func askLogin(_ question: LoginQuestion) async throws -> [String] {
        guard let answers = await ask(cancelled: nil, { .login(question, $0) }) else { throw CancellationError() }
        return answers
    }

    /// Removes the question again when the connection attempt is cancelled.
    private func ask<Answer: Sendable>(
        cancelled: Answer, _ kind: (@escaping (Answer) -> Void) -> Kind
    ) async -> Answer {
        let (answers, continuation) = AsyncStream<Answer>.makeStream()
        let question = Question(kind: kind { continuation.yield($0) })
        queue.append(question)
        if queue.count == 1 && !isPausing { showNext() }
        defer { remove(question) }
        for await answer in answers { return answer }
        return cancelled
    }

    @ObservationIgnored private var isPausing = false

    /// The next question waits until the alert of the previous one is gone; SwiftUI would
    /// otherwise not show it, because the alert never stopped being presented.
    private func remove(_ question: Question) {
        queue.removeAll { $0.id == question.id }
        guard current?.id == question.id else { return }
        current = nil
        // The server that has just got an answer goes first: the user may already be typing its next code.
        showNext(after: .milliseconds(600), preferring: question.login)
    }

    @ObservationIgnored private var lastInput: ContinuousClock.Instant?

    func terminalGotInput() { lastInput = .now }

    /// An alert takes the keyboard away from the terminal: the rest of what somebody is typing would go to another server.
    private func showNext(after pause: Duration = .zero, preferring login: String? = nil) {
        isPausing = true
        Task {
            try? await Task.sleep(for: pause)
            while let lastInput, .now - lastInput < .seconds(1) { try? await Task.sleep(for: .milliseconds(100)) }
            isPausing = false
            current = queue.first { $0.login == login } ?? queue.first
        }
    }
}
