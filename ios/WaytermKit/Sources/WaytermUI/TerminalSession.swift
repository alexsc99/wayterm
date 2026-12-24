import Foundation
import Observation
import SwiftTerm
import SwiftUI
import WaytermCore

/// One terminal tab. It keeps its terminal view, so the content survives switching tabs and reconnecting.
@MainActor
@Observable
final class TerminalSession: Identifiable {
    enum State: Equatable {
        case connecting
        case connected
        /// The connection was lost and is being restored.
        case reconnecting(attempt: Int)
        /// The remote shell has exited.
        case ended
        case failed(String)
    }

    private static let retryDelays: [Duration] = [.seconds(1), .seconds(2), .seconds(5), .seconds(10), .seconds(20)]
    /// Leaves modes of the lost program: alternate screen, scroll region, mouse reporting, bracketed paste,
    /// hidden cursor, colours. 1049l and the scroll region move the cursor, hence it is saved (ESC 7) before
    /// and, for the region, restored (ESC 8) afterwards; the new shell would otherwise overwrite old output.
    static let resetModes =
        "\u{1b}7\u{1b}[?1049l\u{1b}7\u{1b}[r\u{1b}8\u{1b}[?1000l\u{1b}[?1002l\u{1b}[?1003l\u{1b}[?1006l"
        + "\u{1b}[?1l\u{1b}[?2004l\u{1b}[?25h\u{1b}[0m"

    let id = UUID()
    private(set) var state = State.connecting
    private(set) var connection: SSHConnection?
    /// Working directory reported by the shell (OSC 7).
    private(set) var currentDirectory: String?
    private var serverTitle = ""

    @ObservationIgnored let view: TerminalView
    @ObservationIgnored let connector: HostConnector
    @ObservationIgnored private let settings: () -> AppSettings
    @ObservationIgnored private var shell: SSHShell?
    @ObservationIgnored private var task: Task<Void, Never>?
    @ObservationIgnored private var retryDelay: Task<Void, Never>?
    @ObservationIgnored private var size = (columns: 80, rows: 24)
    @ObservationIgnored private var hadShell = false

    var host: SSHHost { connector.host }
    var title: String { serverTitle.isEmpty ? host.displayName : serverTitle }

    init(connector: HostConnector, settings: @escaping () -> AppSettings) {
        self.connector = connector
        self.settings = settings
        view = TerminalView(frame: CGRect(x: 0, y: 0, width: 390, height: 600), font: nil)
        view.terminalDelegate = self
        #if os(iOS)
        // Replaced by KeyBar.
        view.inputAccessoryView = nil
        #endif
        applySettings()
    }

    func applySettings() {
        let settings = settings(), theme = TerminalTheme.named(settings.terminalTheme)
        view.font = PlatformFont.monospacedSystemFont(ofSize: settings.fontSize, weight: .regular)
        view.nativeBackgroundColor = PlatformColor(rgb: theme.background)
        view.nativeForegroundColor = PlatformColor(rgb: theme.foreground)
        view.caretColor = PlatformColor(rgb: theme.cursor)
        view.selectedTextBackgroundColor = PlatformColor(rgb: theme.selection, alpha: 0.35)
        view.installColors(
            theme.ansi.map {
                SwiftTerm.Color(
                    red: UInt16($0 >> 16 & 0xff) * 257, green: UInt16($0 >> 8 & 0xff) * 257, blue: UInt16($0 & 0xff) * 257)
            })
        #if os(iOS)
        view.keyboardAppearance = theme.isDark ? .dark : .light
        #endif
    }

    // MARK: Connection

    func connect() {
        close()
        task = Task { await run() }
    }

    func close() {
        task?.cancel()
        retryDelay?.cancel()
        connection?.close()
    }

    /// Skips the remaining delay before the next attempt, for example when the app is opened again.
    func retryNow() { retryDelay?.cancel() }

    private func run() async {
        state = .connecting
        var attempt = 0, wasUnanswered = false
        while !Task.isCancelled {
            do {
                // Only the first attempt was started by the user, the others must not open a dialog.
                if try await runShell(asking: attempt == 0) {
                    state = .ended
                    return
                }
                attempt = 0
                wasUnanswered = false
            } catch is CancellationError {
                // Closed by the user, or a question was dismissed.
                if !Task.isCancelled { state = .failed("Die Verbindung wurde abgebrochen.") }
                return
            } catch {
                guard !Task.isCancelled else { return }
                // Only network problems can resolve themselves; a rejected login must not be repeated.
                guard attempt > 0, Self.isTemporary(error), attempt < Self.retryDelays.count else {
                    state = .failed(error.localizedDescription)
                    return
                }
                // The network may be to blame once. Every further attempt could send another message to a phone.
                if Self.isUnanswered(error) {
                    guard !wasUnanswered else {
                        state = .failed(SSHError.loginRequired.localizedDescription)
                        return
                    }
                    wasUnanswered = true
                }
            }
            guard !Task.isCancelled else { return }
            guard settings().autoReconnect else {
                state = .failed(SSHError.closed.localizedDescription)
                return
            }
            attempt += 1
            state = .reconnecting(attempt: attempt)
            let delay = Self.retryDelays[attempt - 1]
            retryDelay = Task { try? await Task.sleep(for: delay) }
            await retryDelay?.value
        }
    }

    static func isTemporary(_ error: Error) -> Bool {
        switch error as? SSHError {
        case .unreachable, .timeout, .closed, .handshake, .unanswered, .channel, .noChannel: true
        case .jumpHost(_, let reason): isTemporary(reason)
        default: false
        }
    }

    static func isUnanswered(_ error: Error) -> Bool {
        switch error as? SSHError {
        case .unanswered: true
        case .jumpHost(_, let reason): isUnanswered(reason)
        default: false
        }
    }

    /// Returns whether the shell exited by itself; false after a connection loss.
    private func runShell(asking: Bool) async throws -> Bool {
        let connection = try await connector.connect(asking: asking)
        self.connection = connection
        defer {
            connection.close()
            // After "Neu verbinden" these may already belong to the next attempt.
            if self.connection === connection {
                self.connection = nil
                shell = nil
                serverTitle = ""
            }
        }
        let shell = try await connection.openShell(columns: size.columns, rows: size.rows)
        // The connection stays open while the file browser uses it.
        defer { shell.close() }
        try Task.checkCancellation()
        self.shell = shell
        // The view may have been laid out while the shell was being opened.
        shell.resize(columns: size.columns, rows: size.rows)
        if hadShell { view.feed(text: Self.resetModes + "\r\n") }
        hadShell = true
        state = .connected
        for await chunk in shell.output {
            view.feed(byteArray: ArraySlice(chunk))
            shell.consumed(chunk.count)
        }
        try Task.checkCancellation()
        // Repeating this login needs the user again; trying it anyway would only send them another code.
        if shell.exitStatus == nil, connection.neededUser { throw SSHError.loginRequired }
        return shell.exitStatus != nil
    }

    // MARK: Input

    func send(_ snippet: String, enter: Bool) {
        shell?.write(Data((snippet + (enter ? "\r" : "")).utf8))
    }

    func paste(_ text: String) { view.pasteText(text) }
}

extension TerminalSession: TerminalViewDelegate {
    func send(source: TerminalView, data: ArraySlice<UInt8>) {
        // Escape sequences are mostly answers of the terminal to a program, not keys.
        if data.first != 0x1b { connector.questions.terminalGotInput() }
        shell?.write(Data(data))
    }

    func sizeChanged(source: TerminalView, newCols: Int, newRows: Int) {
        guard newCols > 1, newRows > 1 else { return }
        size = (newCols, newRows)
        shell?.resize(columns: newCols, rows: newRows)
    }

    func setTerminalTitle(source: TerminalView, title: String) {
        serverTitle = String(title.trimmingCharacters(in: .whitespacesAndNewlines).prefix(80))
    }

    func hostCurrentDirectoryUpdate(source: TerminalView, directory: String?) {
        // OSC 7 sends a file URL, some shells only the path.
        currentDirectory = directory.flatMap { $0.hasPrefix("/") ? $0 : URL(string: $0)?.path(percentEncoded: false) }
    }

    func requestOpenLink(source: TerminalView, request: TerminalLinkRequest) {
        // The text comes from the server: only web pages, no other apps or local files.
        guard let url = URL(string: request.link), let scheme = url.scheme?.lowercased(),
            scheme == "https" || scheme == "http"
        else { return }
        #if os(iOS)
        UIApplication.shared.open(url)
        #else
        NSWorkspace.shared.open(url)
        #endif
    }

    func scrolled(source: TerminalView, position: Double) {}
    func rangeChanged(source: TerminalView, startY: Int, endY: Int) {}
    func clipboardCopy(source: TerminalView, content: Data) {}
}
