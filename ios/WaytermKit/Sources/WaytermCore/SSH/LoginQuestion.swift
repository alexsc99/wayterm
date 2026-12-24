import Foundation
import NIOConcurrencyHelpers

/// Something that only the user can do during a login, for example enter a one-time code.
public struct LoginQuestion: Sendable {
    public struct Prompt: Hashable, Sendable {
        /// Name of the input, for example "Verification code:".
        public let label: String
        /// Whether the input may be visible.
        public let echo: Bool
    }

    public let endpoint: SSHEndpoint
    /// Why the question comes, such as a rejected input.
    public let hint: String?
    /// Everything the server says about it, including its prompts. Empty for the plain password method.
    public let text: String
    /// Empty if the server only says what to do, for example which number to confirm in an app.
    public let prompts: [Prompt]
}

/// Answers with one string per prompt; an error ends the login. Cancelled when the server goes on by itself.
public typealias LoginAnswers = @Sendable (LoginQuestion) async throws -> [String]

/// Passwords the user has typed, by `SSHEndpoint.login`: they only go to the server they were typed for.
/// Never stored, and never a code.
public final class TypedPasswords: Sendable {
    private let passwords = NIOLockedValueBox<[String: String]>([:])

    public init() {}

    public var isEmpty: Bool { passwords.withLockedValue { $0.isEmpty } }

    subscript(login: String) -> String? {
        get { passwords.withLockedValue { $0[login] } }
        set { passwords.withLockedValue { $0[login] = newValue } }
    }
}

/// Prompt of a server. OpenSSH puts the messages of PAM modules above it, only the last line asks something.
struct ServerPrompt {
    let notice: String
    let question: String

    init(_ text: String) {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let start = text.lastIndex(where: \.isNewline).map(text.index(after:)) ?? text.startIndex
        notice = String(text[..<start])
        question = text[start...].trimmingCharacters(in: .whitespaces)
    }

    var label: String { String(question.plain.prefix(100)) }

    /// Whether the password of this account is the answer, same rule as in the desktop app
    /// (`src/utils/passwordPrompt.ts`). Everything else is for the user: codes, but also the password of another
    /// account and the prompts of a password change.
    func asksForPassword(of username: String) -> Bool {
        // No server asks for a password with more than this.
        guard question.utf16.count <= 200, let match = question.wholeMatch(of: Self.password) else { return false }
        let account = username.lowercased()
        return [match.1, match.2, match.3].compactMap { $0?.lowercased() }
            .allSatisfy { $0 == account || $0.hasPrefix(account + "@") }
    }

    /// The groups are names of accounts.
    private static var password: Regex<(Substring, Substring?, Substring?, Substring?)> {
        #/
        (?:\((\S+@[^\s@)]+)\)\s*)?
        (?:(\S+)'s\s+|(?:please\s+)?enter\s+(?:your\s+)?)?
        (?:(?:ldap|unix|ad)\s+)?
        (?:password|passwort|kennwort|mot\s+de\s+passe|first\s+factor)
        (?:\s+(?:for|für)\s+(\S+?))?\s*:?
        /#.ignoresCase()
    }
}

extension String {
    /// Text of a server without characters that control the display or turn the writing direction.
    var plain: String {
        // Colours and other commands for a terminal
        let text = replacing(#/\x1b\[[0-?]*[ -\/]*[@-~]/#, with: "")
        let lines = text.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline).joined(separator: "\n")
        let visible = lines.unicodeScalars.filter {
            $0 == "\n" || $0 == "\t" || ![.control, .format].contains($0.properties.generalCategory)
        }
        return String(visible).trimmingCharacters(in: .whitespacesAndNewlines)
    }
}
