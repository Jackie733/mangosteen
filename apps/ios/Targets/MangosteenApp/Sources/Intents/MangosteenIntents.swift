import AppIntents
import Foundation

/// Action Button / Siri / Shortcuts intent to save an offline-safe task draft without auto-running.
struct SaveQuickDraftIntent: AppIntent {
    static let title: LocalizedStringResource = "保存 Mangosteen 任务草稿"
    static let description = IntentDescription("将选中的文字或灵感存为 Mangosteen 待确认草稿，不直接执行任务。")
    static let openAppWhenRun: Bool = true

    @Parameter(title: "任务内容")
    var content: String

    @MainActor
    func perform() async throws -> some IntentResult & ProvidesDialog {
        var existing = UserDefaults.standard.stringArray(forKey: "mgs.local.drafts") ?? []
        let trimmed = content.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty {
            existing.insert(trimmed, at: 0)
            UserDefaults.standard.set(existing, forKey: "mgs.local.drafts")
            return .result(dialog: "已保存至 Mangosteen 本机草稿箱")
        }
        return .result(dialog: "内容为空，未保存")
    }
}

/// Zero-extension Siri / Shortcuts status check reporting current pending approvals and active runs.
struct CheckMangosteenStatusIntent: AppIntent {
    static let title: LocalizedStringResource = "查看 Mangosteen 任务状态"
    static let description = IntentDescription("播报当前待你拍板的审批数和后台运行中的任务数。")
    static let openAppWhenRun: Bool = false

    @MainActor
    func perform() async throws -> some IntentResult & ProvidesDialog {
        let attention = UserDefaults.standard.integer(forKey: "mgs.intent.attentionCount")
        let running = UserDefaults.standard.integer(forKey: "mgs.intent.runningCount")
        if attention == 0 && running == 0 {
            return .result(dialog: "当前所有任务均已平稳完成，没有待确认事项。")
        }
        if attention > 0 {
            return .result(dialog: "当前有 \(attention) 项待你拍板，\(running) 个任务正在后台推进。")
        }
        return .result(dialog: "当前有 \(running) 个任务正在后台运行，暂无待确认项。")
    }
}

struct MangosteenAppShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: SaveQuickDraftIntent(),
            phrases: [
                "用 \(.applicationName) 记录任务草稿",
                "用 \(.applicationName) 记个任务",
                "Save draft in \(.applicationName)",
            ],
            shortTitle: "记录任务草稿",
            systemImageName: "square.and.pencil"
        )
        AppShortcut(
            intent: CheckMangosteenStatusIntent(),
            phrases: [
                "查看 \(.applicationName) 任务状态",
                "\(.applicationName) 有待审批吗",
                "Check \(.applicationName) status",
            ],
            shortTitle: "查看任务状态",
            systemImageName: "checklist"
        )
    }
}
