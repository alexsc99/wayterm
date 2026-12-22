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

/// Opens connections to a host with the stored credentials and asks for what is missing.
@MainActor
struct HostConnector {
    let host: SSHHost
    let store: AppStore
    let questions: ConnectionQuestions

    func connect() async throws -> SSHConnection {
        // The host may have been edited since the terminal was opened.
        let current = store.host(host.id) ?? host
        var chain = try await store.endpoints(for: current)
        for index in chain.indices where chain[index].privateKey == nil && chain[index].password == nil {
            guard let password = await questions.askPassword(for: chain[index]) else { throw CancellationError() }
            chain[index].password = password
        }
        let policy = HostKeyPolicy(store: store) { [questions] in await questions.askHostKey($0) }
        return try await SSHConnection.connect(chain: chain, verifier: policy)
    }
}

/// Questions of running connection attempts, answered one after the other in alerts.
@MainActor
@Observable
final class ConnectionQuestions {
    enum Kind {
        case hostKey(HostKeyPolicy.Question, (Bool) -> Void)
        case password(SSHEndpoint, (String?) -> Void)
    }

    struct Question: Identifiable {
        let id = UUID()
        let kind: Kind
    }

    private var queue: [Question] = []
    private(set) var current: Question?

    func askHostKey(_ question: HostKeyPolicy.Question) async -> Bool {
        await ask(cancelled: false) { .hostKey(question, $0) }
    }

    func askPassword(for endpoint: SSHEndpoint) async -> String? {
        await ask(cancelled: nil) { .password(endpoint, $0) }
    }

    /// Removes the question again when the connection attempt is cancelled.
    private func ask<Answer: Sendable>(
        cancelled: Answer, _ kind: (@escaping (Answer) -> Void) -> Kind
    ) async -> Answer {
        let (answers, continuation) = AsyncStream<Answer>.makeStream()
        let question = Question(kind: kind { continuation.yield($0) })
        queue.append(question)
        if queue.count == 1 && !isPausing { current = question }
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
        isPausing = true
        Task {
            try? await Task.sleep(for: .milliseconds(600))
            isPausing = false
            current = queue.first
        }
    }
}
