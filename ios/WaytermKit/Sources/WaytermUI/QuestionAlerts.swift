import SwiftUI
import WaytermCore

/// Alerts for unknown host keys and for what a login needs. Attached to every screen that can be in
/// front, because an alert behind a full screen cover would stay invisible.
struct QuestionAlerts: ViewModifier {
    let questions: ConnectionQuestions
    let isActive: Bool
    /// Inputs of the current question, by prompt.
    @State private var inputs: [Int: String] = [:]

    private var hostKey: (question: HostKeyPolicy.Question, answer: (Bool) -> Void)? {
        guard isActive, case .hostKey(let question, let answer) = questions.current?.kind else { return nil }
        return (question, answer)
    }

    private var login: (question: LoginQuestion, answer: ([String]?) -> Void)? {
        guard isActive, case .login(let question, let answer) = questions.current?.kind else { return nil }
        return (question, answer)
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
            .alert(
                "Anmeldung bei „\(login?.question.endpoint.name ?? "")“", isPresented: .constant(login != nil),
                presenting: login
            ) { item in
                let prompts = item.question.prompts
                ForEach(prompts.indices, id: \.self) { index in
                    if prompts[index].echo {
                        TextField(prompts[index].label, text: input(index)).technicalInput()
                    } else {
                        SecureField(prompts[index].label, text: input(index))
                    }
                }
                Button("Abbrechen", role: .cancel) { item.answer(nil) }
                if !prompts.isEmpty {
                    Button("Anmelden") { item.answer(prompts.indices.map { inputs[$0] ?? "" }) }
                }
            } message: { item in
                Text(item.question.message)
            }
            // Also when the question was withdrawn, for example because the server hung up.
            .onChange(of: questions.current?.id) { inputs = [:] }
    }

    private func input(_ index: Int) -> Binding<String> {
        Binding { inputs[index] ?? "" } set: { inputs[index] = $0 }
    }
}

extension LoginQuestion {
    /// What the server says is marked as such. Its prompts are repeated, because long ones do not fit into the fields.
    var message: String {
        let server = text.isEmpty ? nil : "Nachricht des Servers:\n" + text
        return ["\(endpoint.username)@\(endpoint.hostname)", hint, server].compactMap(\.self).joined(separator: "\n\n")
    }
}
