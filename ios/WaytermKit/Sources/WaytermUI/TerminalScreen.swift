import SwiftTerm
import SwiftUI
import WaytermCore

struct TerminalScreen: View {
    @Bindable var model: AppModel
    @State private var showsSnippets = false
    @State private var filesSession: TerminalSession?

    private var theme: TerminalTheme { .named(model.store.settings.terminalTheme) }

    var body: some View {
        VStack(spacing: 0) {
            header
            ZStack(alignment: .bottom) {
                Color(rgb: theme.background)
                if let session = model.activeSession {
                    TerminalHost(view: session.view).padding(.horizontal, 4)
                    SessionStatus(session: session, model: model)
                }
            }
            #if os(iOS)
            if let session = model.activeSession { KeyBar(view: session.view).id(session.id) }
            #endif
        }
        .background(Color(rgb: theme.background).ignoresSafeArea())
        // Also applies to the status bar, the menu and alerts, unlike the environment value.
        .preferredColorScheme(theme.isDark ? .dark : .light)
        .sheet(isPresented: $showsSnippets) {
            if let session = model.activeSession {
                SnippetPicker(store: model.store) { session.send($0, enter: $1) }
            }
        }
        .sheet(item: $filesSession) { session in
            FilesScreen(
                browser: FileBrowser(
                    connector: model.connector(for: session.host), sharing: session.connection,
                    startPath: session.currentDirectory))
        }
        .modifier(QuestionAlerts(questions: model.questions, isActive: filesSession == nil && !showsSnippets))
        #if os(iOS)
        .onAppear { UIApplication.shared.isIdleTimerDisabled = model.store.settings.keepScreenOn }
        .onDisappear { UIApplication.shared.isIdleTimerDisabled = false }
        #endif
    }

    private var header: some View {
        HStack(spacing: 4) {
            Button { model.isTerminalVisible = false } label: { icon("chevron.down") }
                .accessibilityLabel("Zurück zu den Hosts")

            ScrollViewReader { scroll in
                ScrollView(.horizontal) {
                    HStack(spacing: 6) {
                        ForEach(model.sessions) { session in
                            SessionTab(
                                session: session, isActive: session.id == model.activeSessionId,
                                select: { model.activeSessionId = session.id }, close: { model.close(session) }
                            )
                            .id(session.id)
                        }
                    }
                }
                .scrollIndicators(.hidden)
                .onChange(of: model.activeSessionId, initial: true) { _, id in withAnimation { scroll.scrollTo(id) } }
            }

            Button { showsSnippets = true } label: { icon("text.badge.plus") }
                .accessibilityLabel("Snippets")
                .disabled(model.activeSession?.state != .connected)
            Menu {
                if let session = model.activeSession {
                    Button("Einfügen", systemImage: "doc.on.clipboard") {
                        if let text = Clipboard.text { session.paste(text) }
                    }
                    Button("Dateien", systemImage: "folder") { filesSession = session }
                    Button("Duplizieren", systemImage: "plus.square.on.square") { model.openTerminal(session.host) }
                    Button("Neu verbinden", systemImage: "arrow.clockwise") { session.connect() }
                    Divider()
                    Button("Schließen", systemImage: "xmark", role: .destructive) { model.close(session) }
                }
            } label: {
                icon("ellipsis.circle")
            }
            .accessibilityLabel("Aktionen")
        }
        .buttonStyle(.plain)
        .foregroundStyle(Color(rgb: theme.foreground))
        .padding(.horizontal, 6)
        .padding(.vertical, 4)
    }

    private func icon(_ name: String) -> some View {
        Image(systemName: name).font(.system(size: 17, weight: .medium)).frame(width: 38, height: 38)
            .contentShape(.rect)
    }
}

private struct SessionTab: View {
    let session: TerminalSession
    let isActive: Bool
    let select: () -> Void
    let close: () -> Void

    var body: some View {
        HStack(spacing: 6) {
            Button(action: select) {
                HStack(spacing: 6) {
                    Circle().fill(session.statusColor).frame(width: 7, height: 7)
                    Text(session.title).font(.footnote.weight(.medium)).lineLimit(1).frame(maxWidth: 150)
                }
                .frame(minHeight: 34)
                .contentShape(.rect)
            }
            if isActive {
                Button(action: close) {
                    Image(systemName: "xmark").font(.system(size: 10, weight: .bold)).frame(width: 24, height: 34)
                        .contentShape(.rect)
                }
                .accessibilityLabel("\(session.title) schließen")
            }
        }
        .padding(.leading, 10)
        .padding(.trailing, isActive ? 2 : 10)
        .background(.primary.opacity(isActive ? 0.14 : 0.05), in: .rect(cornerRadius: 9))
        .fixedSize()
        .accessibilityAddTraits(isActive ? .isSelected : [])
    }
}

extension TerminalSession {
    var statusColor: SwiftUI.Color {
        switch state {
        case .connecting, .reconnecting: .orange
        case .connected: .green
        case .ended: .gray
        case .failed: .red
        }
    }
}

/// Card above the terminal while there is no connection.
private struct SessionStatus: View {
    let session: TerminalSession
    let model: AppModel

    var body: some View {
        switch session.state {
        case .connected:
            EmptyView()
        case .connecting:
            card { ProgressView("Verbinde mit \(session.host.displayName) …") }
        case .reconnecting(let attempt):
            card {
                ProgressView("Verbindung verloren, Versuch \(attempt) …")
                buttons { Button("Jetzt verbinden") { session.retryNow() }.buttonStyle(.borderedProminent) }
            }
        case .ended:
            card {
                Text("Sitzung beendet")
                buttons { Button("Neu verbinden") { session.connect() }.buttonStyle(.borderedProminent) }
            }
        case .failed(let message):
            card {
                Label("Keine Verbindung", systemImage: "exclamationmark.triangle.fill").foregroundStyle(.red)
                ScrollView { Text(message).font(.callout).textSelection(.enabled) }
                    .frame(maxHeight: 220).fixedSize(horizontal: false, vertical: true)
                buttons { Button("Neu verbinden") { session.connect() }.buttonStyle(.borderedProminent) }
            }
        }
    }

    private func card<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        VStack(spacing: 12, content: content)
            .multilineTextAlignment(.center)
            .padding(16)
            .frame(maxWidth: 420)
            .background(.regularMaterial, in: .rect(cornerRadius: 16))
            .padding(12)
    }

    private func buttons<Content: View>(@ViewBuilder _ primary: () -> Content) -> some View {
        HStack {
            Button("Schließen") { model.close(session) }.buttonStyle(.bordered)
            primary()
        }
    }
}

/// Shows the terminal view of a session; the view itself belongs to the session.
struct TerminalHost {
    let view: TerminalView

    @MainActor
    private func attach(to container: PlatformView) {
        guard view.superview !== container else { return }
        for old in container.subviews { old.removeFromSuperview() }
        view.frame = container.bounds
        view.translatesAutoresizingMaskIntoConstraints = false
        container.addSubview(view)
        NSLayoutConstraint.activate([
            view.leadingAnchor.constraint(equalTo: container.leadingAnchor),
            view.trailingAnchor.constraint(equalTo: container.trailingAnchor),
            view.topAnchor.constraint(equalTo: container.topAnchor),
            view.bottomAnchor.constraint(equalTo: container.bottomAnchor),
        ])
        DispatchQueue.main.async {
            #if os(iOS)
            _ = view.becomeFirstResponder()
            #else
            view.window?.makeFirstResponder(view)
            #endif
        }
    }
}

#if os(iOS)
typealias PlatformView = UIView

extension TerminalHost: UIViewRepresentable {
    func makeUIView(context: Context) -> UIView { UIView() }
    func updateUIView(_ container: UIView, context: Context) { attach(to: container) }
}
#else
typealias PlatformView = NSView

extension TerminalHost: NSViewRepresentable {
    func makeNSView(context: Context) -> NSView { NSView() }
    func updateNSView(_ container: NSView, context: Context) { attach(to: container) }
}
#endif
