import SwiftUI

@main
struct BotArkApp: App {
    @State private var store = BotArkStore()
    @Environment(\.scenePhase) private var scenePhase
    @AppStorage(AppPreferences.appearanceKey) private var appearance = AppPreferences.Appearance.system.rawValue

    var body: some Scene {
        WindowGroup {
            RootTabView(store: store)
                .preferredColorScheme(AppPreferences.Appearance(rawValue: appearance)?.colorScheme)
                .onOpenURL { url in
                    if let scheme = url.scheme?.lowercased(), PairingPayload.schemes.contains(scheme) {
                        Task {
                            await store.pair(withUri: url.absoluteString)
                        }
                    }
                }
                #if DEBUG
                .task {
                    if let testUri = ProcessInfo.processInfo.environment["BOTARK_TEST_PAIR_URI"],
                       !testUri.isEmpty {
                        await store.pair(withUri: testUri)
                    }
                }
                #endif
                .onChange(of: scenePhase) { _, newPhase in
                    if newPhase == .active, store.pairedDesktop != nil, !store.connectionState.isBridgeConnected {
                        Task {
                            await store.reconnectDesktop()
                        }
                    }
                }
        }
    }
}
