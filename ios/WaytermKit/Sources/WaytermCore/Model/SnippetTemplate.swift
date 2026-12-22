import Foundation

public struct SnippetVariable: Hashable, Identifiable, Sendable {
    public var name: String
    public var defaultValue: String
    public var id: String { name }
}

/// Placeholders `{{name}}` and `{{name:default}}`, same rules as `src/utils/snippets.ts`.
/// Anything else (such as docker's `{{.Names}}`) stays literal.
public enum SnippetTemplate {
    private static var pattern: Regex<(Substring, Substring, Substring?)> {
        /\{\{\s*([A-Za-z_][A-Za-z0-9_-]*)\s*(?::([^{}]*))?\}\}/
    }

    public static func variables(in command: String) -> [SnippetVariable] {
        var order: [String] = []
        var defaults: [String: String] = [:]
        for match in command.matches(of: pattern) {
            let name = String(match.output.1)
            if !order.contains(name) { order.append(name) }
            // The first occurrence that specifies a default wins.
            if defaults[name] == nil, let value = match.output.2 {
                defaults[name] = value.trimmingCharacters(in: .whitespaces)
            }
        }
        return order.map { SnippetVariable(name: $0, defaultValue: defaults[$0] ?? "") }
    }

    public static func fill(_ command: String, values: [String: String]) -> String {
        let defaults = Dictionary(uniqueKeysWithValues: variables(in: command).map { ($0.name, $0.defaultValue) })
        return command.replacing(pattern) { match in
            let name = String(match.output.1)
            return values[name] ?? defaults[name] ?? ""
        }
    }
}
