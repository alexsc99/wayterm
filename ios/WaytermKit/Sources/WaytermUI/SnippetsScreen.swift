import SwiftUI
import WaytermCore

/// Management of snippets in the settings.
struct SnippetsScreen: View {
    @Bindable var store: AppStore
    @State private var edited: CommandSnippet?

    var body: some View {
        List {
            ForEach(store.snippets) { snippet in
                Button { edited = snippet } label: { SnippetRow(snippet: snippet) }
            }
            .onDelete { store.snippets.remove(atOffsets: $0) }
            .onMove { store.snippets.move(fromOffsets: $0, toOffset: $1) }
        }
        .navigationTitle("Snippets")
        .inlineTitle()
        .toolbar { Button("Neues Snippet", systemImage: "plus") { edited = CommandSnippet() } }
        .sheet(item: $edited) { SnippetEditor(store: store, snippet: $0) }
    }
}

private struct SnippetRow: View {
    let snippet: CommandSnippet

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(snippet.title).foregroundStyle(Color.primary)
            Text(snippet.command).font(.caption.monospaced()).foregroundStyle(Color.secondary).lineLimit(2)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(.rect)
    }
}

private struct SnippetEditor: View {
    let store: AppStore
    @State var snippet: CommandSnippet
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Form {
                TextField("Titel", text: $snippet.title)
                Section {
                    TextField("Befehl", text: $snippet.command, axis: .vertical)
                        .font(.body.monospaced()).lineLimit(2...8).technicalInput()
                } footer: {
                    Text("Platzhalter: {{name}} oder {{name:standard}}")
                }
                Toggle("Mit Enter ausführen", isOn: $snippet.sendEnter)
            }
            .formStyle(.grouped)
            .navigationTitle("Snippet")
            .inlineTitle()
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Abbrechen") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Sichern") {
                        if let index = store.snippets.firstIndex(where: { $0.id == snippet.id }) {
                            store.snippets[index] = snippet
                        } else {
                            store.snippets.append(snippet)
                        }
                        dismiss()
                    }
                    .disabled(snippet.title.isEmpty || snippet.command.isEmpty)
                }
            }
        }
    }
}

/// Selection in the terminal; asks for the values of placeholders before sending.
struct SnippetPicker: View {
    let store: AppStore
    let send: (String, Bool) -> Void
    @State private var filled: CommandSnippet?
    @State private var values: [String: String] = [:]
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List(store.snippets) { snippet in
                Button {
                    let variables = SnippetTemplate.variables(in: snippet.command)
                    if variables.isEmpty {
                        finish(snippet)
                    } else {
                        values = Dictionary(uniqueKeysWithValues: variables.map { ($0.name, $0.defaultValue) })
                        filled = snippet
                    }
                } label: {
                    SnippetRow(snippet: snippet)
                }
            }
            .navigationTitle("Snippets")
            .inlineTitle()
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Schließen") { dismiss() } } }
            .navigationDestination(item: $filled) { snippet in
                Form {
                    Section {
                        ForEach(SnippetTemplate.variables(in: snippet.command)) { variable in
                            LabeledContent(variable.name) {
                                TextField(
                                    variable.name,
                                    text: .init(get: { values[variable.name] ?? "" }, set: { values[variable.name] = $0 })
                                )
                                .technicalInput().multilineTextAlignment(.trailing)
                            }
                        }
                    }
                    Section("Vorschau") {
                        Text(SnippetTemplate.fill(snippet.command, values: values)).font(.callout.monospaced())
                    }
                    Button(snippet.sendEnter ? "Ausführen" : "Einfügen") { finish(snippet) }
                }
                .formStyle(.grouped)
                .navigationTitle(snippet.title)
                .inlineTitle()
            }
        }
        .presentationDetents([.medium, .large])
    }

    private func finish(_ snippet: CommandSnippet) {
        send(SnippetTemplate.fill(snippet.command, values: values), snippet.sendEnter)
        dismiss()
    }
}
