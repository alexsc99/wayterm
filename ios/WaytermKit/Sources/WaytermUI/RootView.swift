import SwiftUI
import WaytermCore

/// Entry point of the app.
public struct RootView: View {
    @State private var model: AppModel
    @Environment(\.scenePhase) private var scenePhase

    public init(store: AppStore) {
        _model = State(initialValue: AppModel(store: store))
    }

    public var body: some View {
        @Bindable var store = model.store
        TabView {
            HostsScreen(model: model).tabItem { Label("Hosts", systemImage: "server.rack") }
            KeysScreen(store: model.store).tabItem { Label("Schlüssel", systemImage: "key") }
            SettingsScreen(store: model.store).tabItem { Label("Einstellungen", systemImage: "gearshape") }
        }
        .tint(.blue)
        .fullScreen(isPresented: $model.isTerminalVisible) { TerminalScreen(model: model).tint(.blue) }
        .errorAlert("Speicherfehler", message: $store.storageError)
        .onChange(of: model.store.settings) { model.applySettings() }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { model.appBecameActive() }
            #if os(iOS)
            if phase == .background {
                BackgroundTime.request(ifNeeded: !model.sessions.isEmpty || model.filesHost != nil)
            }
            #endif
        }
    }
}

#if os(iOS)
/// Keeps connections alive for the short time iOS grants, so that a quick look into another app (at a
/// one-time code, for example) does not interrupt them. Afterwards iOS suspends the app and the sessions
/// reconnect on return.
@MainActor
private enum BackgroundTime {
    private static var task = UIBackgroundTaskIdentifier.invalid

    static func request(ifNeeded needed: Bool) {
        guard needed, task == .invalid else { return }
        task = UIApplication.shared.beginBackgroundTask(withName: "SSH") { end() }
    }

    private static func end() {
        UIApplication.shared.endBackgroundTask(task)
        task = .invalid
    }
}
#endif
