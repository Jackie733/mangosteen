import AppIntents
import Foundation

/// Zero-extension Share Sheet & Action Button shortcut replacement (works with Free Apple ID,
/// no Share Extension target or App Groups entitlement required!).
struct SaveQuickDraftIntent: AppIntent {
    static let title: LocalizedStringResource = "保存 Mangosteen 任务草稿"
    static let description = IntentDescription("将选中的文字或灵感存为 Mangosteen 待确认草稿，不直接执行任务。")
    static let openAppWhenRun: Bool = true

    @Parameter(title: "任务内容")
    var content: String

    @MainActor
    func perform() async throws -> some IntentResult {
        var existing = UserDefaults.standard.stringArray(forKey: "mgs.local.drafts") ?? []
        let trimmed = content.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty {
            existing.insert(trimmed, at: 0)
            UserDefaults.standard.set(existing, forKey: "mgs.local.drafts")
        }
        return .result()
    }
}

struct MangosteenAppShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: SaveQuickDraftIntent(),
            phrases: [
                "用 \(.applicationName) 记录任务草稿",
                "Save draft in \(.applicationName)",
            ],
            shortTitle: "记录任务草稿",
            systemImageName: "square.and.pencil"
        )
    }
}
