/// Colours of a terminal, taken from the presets in `src/utils/terminalThemes.ts`.
struct TerminalTheme: Identifiable, Hashable, Sendable {
    let id: String
    let label: String
    let isDark: Bool
    let background: UInt32
    let foreground: UInt32
    let cursor: UInt32
    let selection: UInt32
    let ansi: [UInt32]

    static func named(_ id: String) -> TerminalTheme { all.first { $0.id == id } ?? all[0] }

    static let all: [TerminalTheme] = [
        .init(
            id: "wayterm-vivid", label: "Wayterm Vivid", isDark: true,
            background: 0x0C0E14, foreground: 0xE6E8EE, cursor: 0xA6E22E, selection: 0x5299F2,
            ansi: [
                0x10131A, 0xFF5555, 0x8CE10B, 0xE6DB74, 0x5299F2, 0xAE81FF, 0x38CCD1, 0xD8DEE9,
                0x68707D, 0xFF6E6E, 0xA6E22E, 0xFFD866, 0x66D9EF, 0xC792EA, 0x56D8E6, 0xFFFFFF,
            ]),
        .init(
            id: "zinc", label: "Zinc", isDark: true,
            background: 0x09090B, foreground: 0xF4F4F5, cursor: 0x38BDF8, selection: 0x38BDF8,
            ansi: [
                0x18181B, 0xEF4444, 0x22C55E, 0xEAB308, 0x3B82F6, 0xA855F7, 0x06B6D4, 0xF4F4F5,
                0x71717A, 0xF87171, 0x4ADE80, 0xFDE047, 0x60A5FA, 0xC084FC, 0x22D3EE, 0xFFFFFF,
            ]),
        .init(
            id: "dracula", label: "Dracula", isDark: true,
            background: 0x282A36, foreground: 0xF8F8F2, cursor: 0xF8F8F2, selection: 0xBD93F9,
            ansi: [
                0x21222C, 0xFF5555, 0x50FA7B, 0xF1FA8C, 0xBD93F9, 0xFF79C6, 0x8BE9FD, 0xF8F8F2,
                0x6272A4, 0xFF6E6E, 0x69FF94, 0xFFFFA5, 0xD6ACFF, 0xFF92DF, 0xA4FFFF, 0xFFFFFF,
            ]),
        .init(
            id: "nord", label: "Nord", isDark: true,
            background: 0x2E3440, foreground: 0xD8DEE9, cursor: 0xD8DEE9, selection: 0x88C0D0,
            ansi: [
                0x3B4252, 0xBF616A, 0xA3BE8C, 0xEBCB8B, 0x81A1C1, 0xB48EAD, 0x88C0D0, 0xE5E9F0,
                0x616E88, 0xBF616A, 0xA3BE8C, 0xEBCB8B, 0x81A1C1, 0xB48EAD, 0x8FBCBB, 0xECEFF4,
            ]),
        .init(
            id: "solarized-dark", label: "Solarized Dunkel", isDark: true,
            background: 0x002B36, foreground: 0x839496, cursor: 0x93A1A1, selection: 0x268BD2,
            ansi: [
                0x073642, 0xDC322F, 0x859900, 0xB58900, 0x268BD2, 0xD33682, 0x2AA198, 0xEEE8D5,
                0x586E75, 0xCB4B16, 0x859900, 0xB58900, 0x268BD2, 0x6C71C4, 0x2AA198, 0xFDF6E3,
            ]),
        .init(
            id: "solarized-light", label: "Solarized Hell", isDark: false,
            background: 0xFDF6E3, foreground: 0x657B83, cursor: 0x586E75, selection: 0x268BD2,
            ansi: [
                0x073642, 0xDC322F, 0x859900, 0xB58900, 0x268BD2, 0xD33682, 0x2AA198, 0x586E75,
                0x93A1A1, 0xCB4B16, 0x859900, 0xB58900, 0x268BD2, 0x6C71C4, 0x2AA198, 0x002B36,
            ]),
        .init(
            id: "gruvbox-dark", label: "Gruvbox Dunkel", isDark: true,
            background: 0x282828, foreground: 0xEBDBB2, cursor: 0xEBDBB2, selection: 0xD5C4A1,
            ansi: [
                0x282828, 0xCC241D, 0x98971A, 0xD79921, 0x458588, 0xB16286, 0x689D6A, 0xA89984,
                0x928374, 0xFB4934, 0xB8BB26, 0xFABD2F, 0x83A598, 0xD3869B, 0x8EC07C, 0xEBDBB2,
            ]),
        .init(
            id: "one-dark", label: "One Dark", isDark: true,
            background: 0x282C34, foreground: 0xABB2BF, cursor: 0x528BFF, selection: 0x61AFEF,
            ansi: [
                0x282C34, 0xE06C75, 0x98C379, 0xE5C07B, 0x61AFEF, 0xC678DD, 0x56B6C2, 0xABB2BF,
                0x5C6370, 0xE06C75, 0x98C379, 0xE5C07B, 0x61AFEF, 0xC678DD, 0x56B6C2, 0xFFFFFF,
            ]),
        .init(
            id: "tokyo-night", label: "Tokyo Night", isDark: true,
            background: 0x1A1B26, foreground: 0xC0CAF5, cursor: 0xC0CAF5, selection: 0x7AA2F7,
            ansi: [
                0x15161E, 0xF7768E, 0x9ECE6A, 0xE0AF68, 0x7AA2F7, 0xBB9AF7, 0x7DCFFF, 0xA9B1D6,
                0x414868, 0xFF899D, 0x9FE044, 0xFABA4A, 0x8DB0FF, 0xC7A9FF, 0xA4DAFF, 0xC0CAF5,
            ]),
        .init(
            id: "catppuccin-mocha", label: "Catppuccin Mocha", isDark: true,
            background: 0x1E1E2E, foreground: 0xCDD6F4, cursor: 0xF5E0DC, selection: 0x9399B2,
            ansi: [
                0x45475A, 0xF38BA8, 0xA6E3A1, 0xF9E2AF, 0x89B4FA, 0xF5C2E7, 0x94E2D5, 0xBAC2DE,
                0x585B70, 0xF38BA8, 0xA6E3A1, 0xF9E2AF, 0x89B4FA, 0xF5C2E7, 0x94E2D5, 0xA6ADC8,
            ]),
        .init(
            id: "monokai", label: "Monokai", isDark: true,
            background: 0x272822, foreground: 0xF8F8F2, cursor: 0xF8F8F0, selection: 0x66D9EF,
            ansi: [
                0x272822, 0xF92672, 0xA6E22E, 0xF4BF75, 0x66D9EF, 0xAE81FF, 0xA1EFE4, 0xF8F8F2,
                0x75715E, 0xF92672, 0xA6E22E, 0xF4BF75, 0x66D9EF, 0xAE81FF, 0xA1EFE4, 0xF9F8F5,
            ]),
        .init(
            id: "github-light", label: "GitHub Hell", isDark: false,
            background: 0xFFFFFF, foreground: 0x1F2328, cursor: 0x0969DA, selection: 0x0969DA,
            ansi: [
                0x24292F, 0xCF222E, 0x116329, 0x4D2D00, 0x0969DA, 0x8250DF, 0x1B7C83, 0x6E7781,
                0x57606A, 0xA40E26, 0x1A7F37, 0x633C01, 0x218BFF, 0xA475F9, 0x3192AA, 0x8C959F,
            ]),
    ]
}
