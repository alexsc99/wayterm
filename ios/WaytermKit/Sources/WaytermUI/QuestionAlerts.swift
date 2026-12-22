import SwiftUI
import WaytermCore

/// Alerts for unknown host keys and missing passwords. Attached to every screen that can be in
/// front, because an alert behind a full screen cover would stay invisible.
struct QuestionAlerts: ViewModifier {
    let questions: ConnectionQuestions
    let isActive: Bool
    @State private var password = ""

    private var hostKey: (question: HostKeyPolicy.Question, answer: (Bool) -> Void)? {
        guard isActive, case .hostKey(let question, let answer) = questions.current?.kind else { return nil }
        return (question, answer)
    }

    private var login: (endpoint: SSHEndpoint, answer: (String?) -> Void)? {
        guard isActive, case .password(let endpoint, let answer) = questions.current?.kind else { return nil }
        return (endpoint, answer)
    }

    func body(content: Content) -> some View {
        content
            .alert(
                "Unbekannter Host-Schlüssel", isPresented: .constant(hostKey != nil), presenting: hostKey
            ) { item in
                Button("Ablehnen", role: .cancel) { item.answer(false) }
                Button("Vertrauen und verbinden") { item.answer(true) }
            } message: { item in
                Text(
                    "\(item.question.hostname):\(String(item.question.port))\n\n\(item.question.key.algorithm)\n\(item.question.key.fingerprint)\n\nVergleiche den Fingerabdruck über einen unabhängigen Kanal, zum Beispiel mit der Desktop-App."
                )
            }
            .alert("Passwort", isPresented: .constant(login != nil), presenting: login) { item in
                SecureField("Passwort", text: $password)
                Button("Abbrechen", role: .cancel) { finish(nil, item.answer) }
                Button("Verbinden") { finish(password, item.answer) }
            } message: { item in
                Text("\(item.endpoint.username)@\(item.endpoint.hostname)")
            }
    }

    private func finish(_ value: String?, _ answer: (String?) -> Void) {
        answer(value)
        password = ""
    }
}
