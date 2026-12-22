import SwiftUI

#if os(iOS)
import UIKit

typealias PlatformColor = UIColor
typealias PlatformFont = UIFont
#else
// The macOS branches only exist so that the tests run without a simulator.
import AppKit

typealias PlatformColor = NSColor
typealias PlatformFont = NSFont
#endif

extension PlatformColor {
    convenience init(rgb: UInt32, alpha: CGFloat = 1) {
        self.init(
            red: CGFloat(rgb >> 16 & 0xff) / 255, green: CGFloat(rgb >> 8 & 0xff) / 255,
            blue: CGFloat(rgb & 0xff) / 255, alpha: alpha)
    }
}

extension Color {
    init(rgb: UInt32) {
        self.init(
            red: Double(rgb >> 16 & 0xff) / 255, green: Double(rgb >> 8 & 0xff) / 255, blue: Double(rgb & 0xff) / 255)
    }
}

@MainActor
enum Clipboard {
    static var text: String? {
        get {
            #if os(iOS)
            UIPasteboard.general.string
            #else
            NSPasteboard.general.string(forType: .string)
            #endif
        }
        set {
            #if os(iOS)
            UIPasteboard.general.string = newValue
            #else
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(newValue ?? "", forType: .string)
            #endif
        }
    }
}

enum KeyboardKind { case text, url, number }

extension View {
    /// Host names, user names, paths and commands: no capitalisation, no autocorrection.
    func technicalInput(_ kind: KeyboardKind = .text) -> some View {
        #if os(iOS)
        self
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .keyboardType(kind == .url ? .URL : kind == .number ? .numberPad : .asciiCapable)
        #else
        self.autocorrectionDisabled()
        #endif
    }

    func inlineTitle() -> some View {
        #if os(iOS)
        self.navigationBarTitleDisplayMode(.inline)
        #else
        self
        #endif
    }

    func fullScreen<Content: View>(isPresented: Binding<Bool>, @ViewBuilder content: @escaping () -> Content) -> some View {
        #if os(iOS)
        self.fullScreenCover(isPresented: isPresented, content: content)
        #else
        self.sheet(isPresented: isPresented) { content().frame(width: 390, height: 760) }
        #endif
    }

    /// Alert for errors that need no decision.
    func errorAlert(_ title: LocalizedStringKey, message: Binding<String?>) -> some View {
        alert(title, isPresented: .init(get: { message.wrappedValue != nil }, set: { if !$0 { message.wrappedValue = nil } })) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(message.wrappedValue ?? "")
        }
    }
}
