#if os(iOS)
import SwiftTerm
import SwiftUI

/// Keys that the iOS keyboard lacks. Used instead of SwiftTerm's own bar, whose outer keys lie
/// behind the Dynamic Island in landscape. Stays visible when the keyboard is hidden.
struct KeyBar: View {
    let view: TerminalView
    @State private var control = false
    @State private var option = false
    @State private var isKeyboardVisible = false

    var body: some View {
        HStack(spacing: 6) {
            ScrollView(.horizontal) {
                HStack(spacing: 6) {
                    key("esc") { view.send([0x1b]) }
                    modifierKey("ctrl", isOn: control) {
                        view.controlModifier.toggle()
                        control = view.controlModifier
                    }
                    modifierKey("alt", isOn: option) {
                        view.metaModifier.toggle()
                        option = view.metaModifier
                    }
                    key("Tabulator", icon: "arrow.right.to.line.compact") { view.send(EscapeSequences.cmdTab) }
                    key("Links", icon: "arrow.left") { view.sendKeyLeft() }
                    key("Nach unten", icon: "arrow.down") { view.sendKeyDown() }
                    key("Nach oben", icon: "arrow.up") { view.sendKeyUp() }
                    key("Rechts", icon: "arrow.right") { view.sendKeyRight() }
                    ForEach(["|", "/", "-", "~"], id: \.self) { character in
                        key(character) { view.send(txt: character) }
                    }
                    key("Pos1") { view.sendKeyHome() }
                    key("Ende") { view.sendKeyEnd() }
                    key("Bild ↑") { view.send(EscapeSequences.cmdPageUp) }
                    key("Bild ↓") { view.send(EscapeSequences.cmdPageDown) }
                    ForEach(EscapeSequences.cmdF.indices, id: \.self) { index in
                        key("F\(index + 1)") { view.send(EscapeSequences.cmdF[index]) }
                    }
                }
            }
            .scrollIndicators(.hidden)
            key(
                isKeyboardVisible ? "Tastatur ausblenden" : "Tastatur einblenden",
                icon: isKeyboardVisible ? "keyboard.chevron.compact.down" : "keyboard"
            ) {
                _ = isKeyboardVisible ? view.resignFirstResponder() : view.becomeFirstResponder()
            }
        }
        .padding(.horizontal, 6)
        .padding(.vertical, 5)
        .onAppear {
            control = view.controlModifier
            option = view.metaModifier
        }
        // SwiftTerm switches the modifiers off after the next key.
        .onReceive(NotificationCenter.default.publisher(for: .terminalViewControlModifierReset)) { _ in
            control = view.controlModifier
        }
        .onReceive(NotificationCenter.default.publisher(for: .terminalViewMetaModifierReset)) { _ in
            option = view.metaModifier
        }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { _ in
            isKeyboardVisible = true
        }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in
            isKeyboardVisible = false
        }
    }

    private func key(_ name: String, icon: String? = nil, action: @escaping () -> Void) -> some View {
        Button {
            UIDevice.current.playInputClick()
            action()
        } label: {
            Group { if let icon { Image(systemName: icon) } else { Text(verbatim: name) } }
        }
        .accessibilityLabel(name)
        .buttonStyle(KeyStyle(isOn: false))
        .buttonRepeatBehavior(.enabled)
    }

    private func modifierKey(_ name: String, isOn: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) { Text(verbatim: name) }
            .buttonStyle(KeyStyle(isOn: isOn))
            .accessibilityAddTraits(isOn ? .isSelected : [])
    }
}

private struct KeyStyle: ButtonStyle {
    let isOn: Bool

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 15, weight: .medium))
            .foregroundStyle(isOn ? SwiftUI.Color.white : .primary)
            .padding(.horizontal, 6)
            .frame(minWidth: 36, minHeight: 36)
            .background(
                isOn ? AnyShapeStyle(.blue) : AnyShapeStyle(.primary.opacity(configuration.isPressed ? 0.3 : 0.14)),
                in: .rect(cornerRadius: 8)
            )
            .contentShape(.rect)
    }
}
#endif
