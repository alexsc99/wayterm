import SwiftTerm
import Testing

@testable import WaytermUI

/// After a connection loss the new shell must continue below the old output, whatever was running.
@MainActor
@Suite struct ReconnectTests {
    private func screen(afterLosing program: String) -> [String] {
        let terminal = HeadlessTerminal(options: TerminalOptions(cols: 20, rows: 6)) { _ in }.terminal!
        terminal.feed(text: "eins\r\nzwei\r\n$ " + program)
        terminal.feed(text: TerminalSession.resetModes + "\r\nneu\r\n$ ")
        return (0..<6).map { terminal.getLine(row: $0)!.translateToString(trimRight: true) }
    }

    @Test func outputOfTheShellIsKept() {
        #expect(screen(afterLosing: "ls") == ["eins", "zwei", "$ ls", "neu", "$ ", ""])
    }

    @Test func fullScreenProgramIsLeft() {
        // What vi sends at the start: alternate screen, clear, cursor to the top.
        #expect(
            screen(afterLosing: "vi\r\n\u{1b}[?1049h\u{1b}[2J\u{1b}[H~\r\n~\u{1b}[H")
                == ["eins", "zwei", "$ vi", "", "neu", "$ "])
    }

    @Test func scrollRegionIsRemoved() {
        #expect(screen(afterLosing: "\u{1b}[1;3r\u{1b}[3;3Hapt") == ["eins", "zwei", "$ apt", "neu", "$ ", ""])
    }
}
