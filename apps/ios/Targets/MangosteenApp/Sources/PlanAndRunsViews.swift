import MangosteenDesignSystem
import MangosteenProtocol
import SwiftUI

/// Screen #08: Structured Plan Reader & Editor (`plan.md`), with 1-tap section citation
/// back to Composer and explicit "Execute Plan" confirmation.
struct PlanDocumentView: View {
    struct PlanSection: Identifiable {
        let id: Int
        let heading: String
        let body: String
    }

    @Environment(\.dismiss) private var dismiss
    let appModel: AppModel
    let key: RuntimeTaskKey
    @State var markdown: String
    var onQuoteStep: (String) -> Void
    var onExecutePlan: () -> Void

    @State private var isEditing = false
    @State private var isSaving = false
    @State private var showExecuteConfirm = false

    init(
        appModel: AppModel,
        key: RuntimeTaskKey,
        initialMarkdown: String,
        onQuoteStep: @escaping (String) -> Void,
        onExecutePlan: @escaping () -> Void
    ) {
        self.appModel = appModel
        self.key = key
        self._markdown = State(initialValue: initialMarkdown)
        self.onQuoteStep = onQuoteStep
        self.onExecutePlan = onExecutePlan
    }

    private var sections: [PlanSection] {
        Self.splitSections(markdown)
    }

    var body: some View {
        NavigationStack {
            Group {
                if isEditing {
                    TextEditor(text: $markdown)
                        .font(.system(.subheadline, design: .monospaced))
                        .padding()
                        .background(PlumColors.canvas)
                } else if markdown.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    ScrollView {
                        PlumEmptyState(
                            icon: "doc.text",
                            title: "暂无实施计划",
                            subtitle: "你可以在对话中切换到 Plan 模式让 Agent 起草方案，或点击右上角手动编写。",
                            actionTitle: "新建方案"
                        ) {
                            isEditing = true
                        }
                        .padding()
                    }
                    .background(PlumColors.canvas.ignoresSafeArea())
                } else {
                    ScrollView {
                        VStack(spacing: 14) {
                            ForEach(sections) { sec in
                                PlumCard {
                                    VStack(alignment: .leading, spacing: 10) {
                                        HStack {
                                            Text(sec.heading)
                                                .font(.subheadline.weight(.bold))
                                                .foregroundStyle(PlumColors.textPrimary)
                                            Spacer()
                                            Button {
                                                onQuoteStep("关于方案「\(sec.heading)」：")
                                            } label: {
                                                Label("引用", systemImage: "quote.bubble")
                                                    .font(.caption2.weight(.semibold))
                                                    .foregroundStyle(PlumColors.brand)
                                            }
                                        }
                                        if !sec.body.isEmpty {
                                            PlumMarkdownView(sec.body)
                                        }
                                    }
                                    .padding(16)
                                }
                            }

                            PlumPrimaryButton("按此方案开始实施", systemImage: "play.fill") {
                                showExecuteConfirm = true
                            }
                        }
                        .padding()
                    }
                    .background(PlumColors.canvas.ignoresSafeArea())
                }
            }
            .navigationTitle("实施计划")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
                ToolbarItem(placement: .primaryAction) {
                    if isEditing {
                        Button(isSaving ? "保存中…" : "保存") {
                            savePlan()
                        }
                        .disabled(isSaving)
                    } else {
                        Button("编辑") { isEditing = true }
                    }
                }
            }
            .alert("确认按方案实施？", isPresented: $showExecuteConfirm) {
                Button("取消", role: .cancel) {}
                Button("开始实施") { onExecutePlan() }
            } message: {
                Text("将向主程发送明确指令，切换至 Auto 模式按当前方案编写代码。")
            }
        }
    }

    private func savePlan() {
        isSaving = true
        Task {
            do {
                try await appModel.savePlan(key: key, markdown: markdown)
                appModel.showToast("已保存方案")
                isEditing = false
            } catch {
                appModel.showToast(error.localizedDescription)
            }
            isSaving = false
        }
    }

    private static func splitSections(_ raw: String) -> [PlanSection] {
        let lines = raw.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        var result: [PlanSection] = []
        var heading = "总体方案"
        var buf: [String] = []
        var idx = 0

        func flush() {
            let body = buf.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
            if !body.isEmpty || idx > 0 {
                idx += 1
                result.append(PlanSection(id: idx, heading: heading, body: body))
            }
            buf.removeAll()
        }

        for line in lines {
            if line.hasPrefix("# ") || line.hasPrefix("## ") || line.hasPrefix("### ") {
                if !buf.isEmpty || idx > 0 { flush() }
                heading = line.trimmingCharacters(in: CharacterSet(charactersIn: "# "))
            } else {
                buf.append(line)
            }
        }
        flush()
        return result
    }
}

/// Screen #09: Run History, On-Demand Tool Trace Inspection, Raw Log Viewer, and Model Failure Retry.
struct RunsHistoryView: View {
    @Environment(\.dismiss) private var dismiss
    let appModel: AppModel
    let key: RuntimeTaskKey
    let runs: [AgentRunRecord]

    @State private var selectedRun: AgentRunRecord? = nil
    @State private var traceEvents: [RunTraceEventItem] = []
    @State private var rawLog: String? = nil
    @State private var isLoadingDetail = false
    @State private var isRetrying = false

    var body: some View {
        NavigationStack {
            ScrollView {
                LazyVStack(spacing: 12) {
                    if runs.isEmpty {
                        PlumEmptyState(
                            icon: "clock",
                            title: "暂无运行记录",
                            subtitle: "发送指令后，每一轮模型调用、耗时、工具步骤与费用统计都会记录在此。"
                        )
                    } else {
                        ForEach(runs.reversed()) { run in
                            runCard(run)
                        }
                    }
                }
                .padding()
            }
            .background(PlumColors.canvas.ignoresSafeArea())
            .navigationTitle("运行记录")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
            }
            .sheet(item: $selectedRun) { run in
                runTraceDetailSheet(run)
            }
        }
    }

    private func runCard(_ run: AgentRunRecord) -> some View {
        let tone: PlumTone = {
            switch run.status {
            case "succeeded", "completed": return .good
            case "failed", "error": return .danger
            case "cancelled": return .muted
            default: return .info
            }
        }()

        return PlumCard {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    PlumStatusTag(run.action, tone: .brand)
                    Text(run.effectiveModel ?? run.model)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(PlumColors.textPrimary)
                        .lineLimit(1)
                    Spacer()
                    PlumStatusTag(run.status, tone: tone)
                }

                HStack(spacing: 12) {
                    Label(PlumRelativeTime.formatDuration(ms: run.durationMs), systemImage: "timer")
                    if let tools = run.toolCallsCount {
                        Label("\(tools) 工具调用", systemImage: "wrench")
                    }
                    if let cost = run.cost, cost.apiCostUsd > 0 {
                        Text(String(format: "$%.3f", cost.apiCostUsd))
                            .font(.caption.monospacedDigit())
                    }
                    Spacer()
                    Text(PlumRelativeTime.format(epochMs: run.startedAt))
                }
                .font(.caption)
                .foregroundStyle(PlumColors.textMuted)

                if let err = run.errorSummary, !err.isEmpty {
                    Text(err)
                        .font(.caption)
                        .foregroundStyle(PlumColors.statusDanger)
                        .padding(8)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(PlumColors.statusDangerSoft)
                        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                }

                HStack(spacing: 10) {
                    PlumSoftButton("查看工具轨迹与日志", systemImage: "list.bullet.indent", tone: .info) {
                        selectedRun = run
                        Task { await loadTraceAndLog(runId: run.id) }
                    }
                    if run.status == "failed" || run.status == "error" {
                        PlumSoftButton(isRetrying ? "重试中…" : "恢复重试", systemImage: "arrow.clockwise", tone: .warning) {
                            Task {
                                isRetrying = true
                                try? await appModel.retryReview(key: key)
                                appModel.showToast("已重新触发运行")
                                isRetrying = false
                                dismiss()
                            }
                        }
                    }
                }
            }
            .padding(14)
        }
    }

    private func runTraceDetailSheet(_ run: AgentRunRecord) -> some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    if isLoadingDetail {
                        ProgressView("按需加载轨迹与原始日志…")
                            .frame(maxWidth: .infinity)
                            .padding(.top, 30)
                    } else {
                        if !traceEvents.isEmpty {
                            PlumSectionHeader("工具调用轨迹", trailing: "\(traceEvents.count) 条")
                            ForEach(traceEvents) { ev in
                                PlumCard {
                                    VStack(alignment: .leading, spacing: 6) {
                                        HStack {
                                            Text(ev.toolName ?? ev.type)
                                                .font(.caption.weight(.semibold).monospaced())
                                                .foregroundStyle(ev.isError == true ? PlumColors.statusDanger : PlumColors.brand)
                                            Spacer()
                                            if let ms = ev.durationMs {
                                                Text(PlumRelativeTime.formatDuration(ms: ms))
                                                    .font(.caption2.monospacedDigit())
                                                    .foregroundStyle(PlumColors.textMuted)
                                            }
                                        }
                                        if let sum = ev.summary ?? ev.text ?? ev.message, !sum.isEmpty {
                                            Text(sum)
                                                .font(.caption)
                                                .foregroundStyle(PlumColors.textPrimary)
                                                .textSelection(.enabled)
                                        }
                                        if let out = ev.output, !out.isEmpty {
                                            ScrollView(.horizontal, showsIndicators: true) {
                                                Text(String(out.prefix(1200)))
                                                    .font(.system(.caption2, design: .monospaced))
                                                    .foregroundStyle(PlumColors.textMuted)
                                                    .textSelection(.enabled)
                                            }
                                            .padding(8)
                                            .background(PlumColors.sunken)
                                            .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                                        }
                                    }
                                    .padding(12)
                                }
                            }
                        }

                        if let rawLog, !rawLog.isEmpty {
                            PlumSectionHeader("原始日志")
                            PlumCard {
                                ScrollView(.horizontal, showsIndicators: true) {
                                    Text(rawLog)
                                        .font(.system(.caption2, design: .monospaced))
                                        .foregroundStyle(PlumColors.textPrimary)
                                        .textSelection(.enabled)
                                        .padding(12)
                                }
                            }
                        }
                    }
                }
                .padding()
            }
            .background(PlumColors.canvas.ignoresSafeArea())
            .navigationTitle(run.effectiveModel ?? run.model)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { selectedRun = nil }
                }
            }
        }
    }

    private func loadTraceAndLog(runId: String) async {
        isLoadingDetail = true
        traceEvents = []
        rawLog = nil
        async let traceRes = try? appModel.fetchRunTrace(key: key, runId: runId)
        async let logRes = try? appModel.fetchRunLog(key: key, runId: runId)
        let (tr, lg) = await (traceRes, logRes)
        traceEvents = tr?.events ?? []
        rawLog = lg
        isLoadingDetail = false
    }
}
