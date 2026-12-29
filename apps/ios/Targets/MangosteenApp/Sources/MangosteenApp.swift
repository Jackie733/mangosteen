import MangosteenDesignSystem
import SwiftUI

@main
struct MangosteenApp: App {
    @Environment(\.scenePhase) private var scenePhase
    @State private var appModel = AppModel()

    var body: some Scene {
        WindowGroup {
            ZStack {
                RootTabView(appModel: appModel)
                    .onOpenURL { url in
                        appModel.handleIncomingURL(url)
                    }
                    .task {
                        if appModel.isLocked {
                            _ = await appModel.authenticateBiometrics(reason: "解锁 Mangosteen")
                        }
                        appModel.connectAll()
                    }

                if scenePhase != .active || appModel.isLocked {
                    PrivacyShieldOverlay()
                        .onTapGesture {
                            if appModel.isLocked {
                                Task {
                                    _ = await appModel.authenticateBiometrics(reason: "解锁 Mangosteen")
                                }
                            }
                        }
                }
            }
            .onChange(of: scenePhase) { _, next in
                if next == .background && appModel.requireFaceIDOnOpen {
                    appModel.isLocked = true
                } else if next == .active {
                    appModel.syncQuickIntentDrafts()
                    appModel.reconnectOfflineRuntimes()
                }
            }
        }
    }
}
