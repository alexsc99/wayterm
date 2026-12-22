import SwiftUI
import WaytermCore
import WaytermUI

@main
struct WaytermApp: App {
    private let store = AppStore()

    var body: some Scene {
        WindowGroup { RootView(store: store) }
    }
}
