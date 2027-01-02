import MangosteenDesignSystem
import SwiftUI

@main
struct MangosteenApp: App {
    @Environment(\.scenePhase) private var scenePhase
    @State private var store = WorkspaceStore()

    var body: some Scene {
        WindowGroup {
            ZStack {
                HomeView(store: store)
                    .preferredColorScheme(store.themeMode.colorScheme)
                    .onOpenURL { url in
                        store.handleIncomingURL(url)
                    }
                    .task {
                        if store.isLocked {
                            _ = await store.unlockIfNeeded()
                        }
                        store.sessions.connectAll()
                    }

                if scenePhase != .active || store.isLocked {
                    PrivacyShieldOverlay(isLocked: store.isLocked)
                        .preferredColorScheme(store.themeMode.colorScheme)
                        .onTapGesture {
                            if store.isLocked {
                                Task { _ = await store.unlockIfNeeded() }
                            }
                        }
                }
            }
            .onChange(of: scenePhase) { _, next in
                if next == .background && store.requireFaceIDOnOpen {
                    store.isLocked = true
                } else if next == .active {
                    store.syncQuickIntentDrafts()
                    store.sessions.reconnectOfflineRuntimes()
                }
            }
        }
    }
}
