import MangosteenDesignSystem
import MangosteenProtocol
import SwiftUI

enum WorkbenchTab: String, CaseIterable, Identifiable {
    case diff = "Diff"
    case checks = "检查"
    case review = "审查"
    case plan = "方案"
    case runs = "轨迹"
    case files = "文件"

    var id: String { rawValue }
}

/// Unified Multi-Tab Engineering Inspector Sheet replacing the legacy `square.grid.2x2` menu.
/// Aligns with Desktop's Right Inspector Panel and provides a bottom decision dock straight to Delivery.
struct TaskWorkbenchSheet: View {
    @Environment(\.dismiss) private var dismiss
    let store: WorkspaceStore
    let key: RuntimeTaskKey
    let detail: TaskDetail?
    let isGeneral: Bool
    let onCiteToComposer: (String) -> Void
    let onInsertPrompt: (String) -> Void
    let onExecutePlan: () -> Void
    let onOpenDelivery: () -> Void
    let onReloadDetail: () -> Void

    @State private var selectedTab: WorkbenchTab

    init(
        store: WorkspaceStore,
        key: RuntimeTaskKey,
        detail: TaskDetail?,
        isGeneral: Bool,
        initialTab: WorkbenchTab,
        onCiteToComposer: @escaping (String) -> Void,
        onInsertPrompt: @escaping (String) -> Void,
        onExecutePlan: @escaping () -> Void,
        onOpenDelivery: @escaping () -> Void,
        onReloadDetail: @escaping () -> Void
    ) {
        self.store = store
        self.key = key
        self.detail = detail
        self.isGeneral = isGeneral
        self.onCiteToComposer = onCiteToComposer
        self.onInsertPrompt = onInsertPrompt
        self.onExecutePlan = onExecutePlan
        self.onOpenDelivery = onOpenDelivery
        self.onReloadDetail = onReloadDetail
        let available = isGeneral ? [WorkbenchTab.plan, .runs, .files] : WorkbenchTab.allCases
        self._selectedTab = State(initialValue: available.contains(initialTab) ? initialTab : available[0])
    }

    private var tabs: [WorkbenchTab] {
        isGeneral ? [.plan, .runs, .files] : WorkbenchTab.allCases
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                tabStrip
                Divider().overlay(PlumColors.hairline)

                Group {
                    switch selectedTab {
                    case .diff:
                        DiffInspectorTab(store: store, key: key, onCite: onCiteToComposer)
                    case .checks:
                        ChecksInspectorTab(
                            store: store,
                            key: key,
                            initialSnapshot: detail?.state.latestChecks,
                            onSendFix: onInsertPrompt,
                            onReloadDetail: onReloadDetail
                        )
                    case .review:
                        ReviewInspectorTab(
                            store: store,
                            key: key,
                            initialReport: detail?.state.latestReview,
                            currentCodeTreeHash: detail?.currentCodeTreeHash,
                            onFixSelected: onInsertPrompt,
                            onReloadDetail: onReloadDetail
                        )
                    case .plan:
                        PlanInspectorTab(
                            store: store,
                            key: key,
                            initialMarkdown: detail?.planMarkdown ?? "",
                            onQuoteStep: onCiteToComposer,
                            onExecutePlan: onExecutePlan
                        )
                    case .runs:
                        RunsInspectorTab(
                            store: store,
                            key: key,
                            runs: detail?.state.runs ?? [],
                            onRetried: onReloadDetail
                        )
                    case .files:
                        FilesInspectorTab(store: store, key: key, isGeneral: isGeneral)
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)

                if !isGeneral && (selectedTab == .diff || selectedTab == .checks || selectedTab == .review) {
                    bottomDecisionDock
                }
            }
            .background(PlumColors.surfacePaper.ignoresSafeArea())
            .navigationTitle("工程检查器")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("完成") { dismiss() }
                }
            }
        }
    }

    private var tabStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(tabs) { tab in
                    let active = tab == selectedTab
                    Button {
                        PlumHaptics.selection()
                        selectedTab = tab
                    } label: {
                        HStack(spacing: 5) {
                            Text(tabLabel(tab))
                                .font(.footnote.weight(active ? .semibold : .medium))
                            if let dot = dotColor(for: tab) {
                                Circle().fill(dot).frame(width: 6, height: 6)
                            }
                        }
                        .foregroundStyle(active ? PlumColors.primaryForeground : PlumColors.textSecondary)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 7)
                        .background(active ? PlumColors.primary : PlumColors.surfaceSunken, in: Capsule())
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, PlumSpacing.lg)
            .padding(.vertical, 10)
        }
        .background(PlumColors.surfacePaper)
    }

    private func tabLabel(_ tab: WorkbenchTab) -> String {
        switch tab {
        case .diff:
            let count = detail?.diffStats.filesChanged ?? 0
            return count > 0 ? "Diff (\(count))" : "Diff"
        case .runs:
            let count = detail?.state.runs.count ?? 0
            return count > 0 ? "轨迹 (\(count))" : "轨迹"
        default:
            return tab.rawValue
        }
    }

    private func dotColor(for tab: WorkbenchTab) -> Color? {
        switch tab {
        case .checks:
            guard let checks = detail?.state.latestChecks else { return nil }
            return checks.allPassed ? PlumColors.success.raw : PlumColors.danger.raw
        case .review:
            guard let verdict = detail?.state.latestReview?.verdict else { return nil }
            return verdict == "pass" ? PlumColors.success.raw : PlumColors.warning.raw
        default:
            return nil
        }
    }

    private var bottomDecisionDock: some View {
        HStack(spacing: 10) {
            if selectedTab != .checks {
                PlumSecondaryButton("检查", systemImage: "checkmark.shield") {
                    selectedTab = .checks
                }
            }
            if selectedTab != .review {
                PlumSecondaryButton("审查", systemImage: "sparkles") {
                    selectedTab = .review
                }
            }
            PlumPrimaryButton("交付代码", systemImage: "paperplane.fill") {
                onOpenDelivery()
            }
        }
        .padding(.horizontal, PlumSpacing.lg)
        .padding(.vertical, 10)
        .background(PlumColors.surfacePaper)
        .overlay(alignment: .top) { Divider().overlay(PlumColors.hairline) }
    }
}

// MARK: - Tab 1: Syntax-Highlighted Soft-Wrap Mobile Diff Viewer

private struct DiffInspectorTab: View {
    let store: WorkspaceStore
    let key: RuntimeTaskKey
    let onCite: (String) -> Void

    @State private var diffResponse: TaskDiffResponse? = nil
    @State private var parsedFiles: [ParsedFileDiff] = []
    @State private var selectedIndex = 0
    @State private var softWrap = true
    @State private var activeLineId: Int? = nil
    @State private var isLoading = false
    @State private var errorText: String? = nil

    private var activeFile: ParsedFileDiff? {
        guard !parsedFiles.isEmpty else { return nil }
        return parsedFiles[min(max(selectedIndex, 0), parsedFiles.count - 1)]
    }

    var body: some View {
        VStack(spacing: 0) {
            if isLoading && parsedFiles.isEmpty {
                Spacer()
                ProgressView("加载代码改动…")
                Spacer()
            } else if let errorText, parsedFiles.isEmpty {
                PlumEmptyView(icon: "exclamationmark.triangle", title: "加载失败", subtitle: errorText, actionTitle: "重试") {
                    Task { await loadDiff() }
                }
            } else if let file = activeFile {
                fileNavigatorHeader(file)
                Divider().overlay(PlumColors.hairline)

                let lang = PlumSyntaxHighlighter.language(forPath: file.path)
                if softWrap {
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 0) {
                            ForEach(file.lines) { line in
                                diffLineRow(file: file, line: line, language: lang, wrap: true)
                            }
                        }
                        .padding(.vertical, 6)
                    }
                } else {
                    ScrollView([.vertical, .horizontal]) {
                        LazyVStack(alignment: .leading, spacing: 0) {
                            ForEach(file.lines) { line in
                                diffLineRow(file: file, line: line, language: lang, wrap: false)
                            }
                        }
                        .padding(.vertical, 6)
                    }
                }

                if diffResponse?.observation.diffTruncated == true {
                    Text("完整 Diff 较大已截断，可在电脑端查看全量对比")
                        .font(.caption2)
                        .foregroundStyle(PlumColors.warning.text)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 6)
                        .background(PlumColors.warning.soft)
                }
            } else {
                PlumEmptyView(
                    icon: "checkmark.circle",
                    title: "当前工作区没有代码改动",
                    subtitle: "Agent 修改代码后，可在此逐文件审阅并点击任意行引用回对话。"
                )
            }
        }
        .task {
            await loadDiff()
        }
    }

    private func fileNavigatorHeader(_ file: ParsedFileDiff) -> some View {
        HStack(spacing: 8) {
            Menu {
                ForEach(Array(parsedFiles.enumerated()), id: \.element.id) { idx, item in
                    Button {
                        PlumHaptics.selection()
                        selectedIndex = idx
                        activeLineId = nil
                    } label: {
                        Label(
                            "\(item.shortName) (+\(item.additions) -\(item.deletions))",
                            systemImage: idx == selectedIndex ? "checkmark" : "doc.text"
                        )
                    }
                }
            } label: {
                HStack(spacing: 6) {
                    Text("\(selectedIndex + 1)/\(parsedFiles.count)")
                        .font(.caption2.monospacedDigit().weight(.semibold))
                        .foregroundStyle(PlumColors.textTertiary)
                    Text(file.shortName)
                        .font(.footnote.monospaced().weight(.semibold))
                        .foregroundStyle(PlumColors.textPrimary)
                        .lineLimit(1)
                    Text("+\(file.additions)")
                        .font(.caption2.monospacedDigit().weight(.semibold))
                        .foregroundStyle(PlumColors.success.text)
                    Text("-\(file.deletions)")
                        .font(.caption2.monospacedDigit().weight(.semibold))
                        .foregroundStyle(PlumColors.danger.text)
                    Image(systemName: "chevron.down")
                        .font(.system(size: 9, weight: .semibold))
                        .foregroundStyle(PlumColors.textTertiary)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(PlumColors.surfaceSunken, in: Capsule())
            }
            .buttonStyle(.plain)

            Spacer()

            Button {
                PlumHaptics.selection()
                softWrap.toggle()
            } label: {
                Image(systemName: softWrap ? "arrow.turn.down.left" : "arrow.left.and.right")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(softWrap ? PlumColors.brand : PlumColors.textSecondary)
                    .frame(width: 28, height: 28)
                    .background(softWrap ? PlumColors.brandSoft : PlumColors.surfaceSunken, in: Circle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(softWrap ? "切换为不换行模式" : "切换为软换行模式")

            if parsedFiles.count > 1 {
                HStack(spacing: 4) {
                    Button {
                        PlumHaptics.light()
                        selectedIndex = max(0, selectedIndex - 1)
                        activeLineId = nil
                    } label: {
                        Image(systemName: "chevron.left")
                            .font(.caption.weight(.semibold))
                            .frame(width: 28, height: 28)
                            .background(PlumColors.surfaceSunken, in: Circle())
                    }
                    .buttonStyle(.plain)
                    .disabled(selectedIndex == 0)

                    Button {
                        PlumHaptics.light()
                        selectedIndex = min(parsedFiles.count - 1, selectedIndex + 1)
                        activeLineId = nil
                    } label: {
                        Image(systemName: "chevron.right")
                            .font(.caption.weight(.semibold))
                            .frame(width: 28, height: 28)
                            .background(PlumColors.surfaceSunken, in: Circle())
                    }
                    .buttonStyle(.plain)
                    .disabled(selectedIndex >= parsedFiles.count - 1)
                }
            }
        }
        .padding(.horizontal, PlumSpacing.lg)
        .padding(.vertical, 8)
    }

    private func diffLineRow(file: ParsedFileDiff, line: ParsedDiffLine, language: String?, wrap: Bool) -> some View {
        let isFocused = activeLineId == line.id
        let bg: Color = {
            switch line.kind {
            case .addition: return PlumColors.success.soft
            case .deletion: return PlumColors.danger.soft
            case .hunkHeader: return PlumColors.info.soft
            case .context: return isFocused ? PlumColors.neutralAccent : Color.clear
            }
        }()
        let prefix: String = {
            switch line.kind {
            case .addition: return "+"
            case .deletion: return "-"
            case .hunkHeader: return "@"
            case .context: return " "
            }
        }()
        let lineNumText = line.referenceLineNumber.map(String.init) ?? ""

        return VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .top, spacing: 0) {
                Text(lineNumText)
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(PlumColors.textTertiary)
                    .frame(width: 36, alignment: .trailing)
                    .padding(.trailing, 6)

                Text(prefix)
                    .font(.system(size: 12, weight: .bold, design: .monospaced))
                    .foregroundStyle(
                        line.kind == .addition ? PlumColors.success.text :
                        line.kind == .deletion ? PlumColors.danger.text : PlumColors.textTertiary
                    )
                    .frame(width: 14)

                Group {
                    if line.kind == .hunkHeader {
                        Text(line.text)
                            .foregroundStyle(PlumColors.info.text)
                    } else {
                        Text(PlumSyntaxHighlighter.highlight(line.text, language: language))
                    }
                }
                .font(.system(size: 12, design: .monospaced))
                .fixedSize(horizontal: !wrap, vertical: wrap)
                .frame(maxWidth: wrap ? .infinity : nil, alignment: .leading)
                .padding(.trailing, 12)
            }
            .padding(.vertical, 2.5)
            .frame(minWidth: wrap ? nil : 390, alignment: .leading)
            .background(bg)
            .contentShape(Rectangle())
            .onTapGesture {
                guard line.referenceLineNumber != nil else { return }
                PlumHaptics.light()
                withAnimation(.snappy(duration: 0.18)) {
                    activeLineId = isFocused ? nil : line.id
                }
            }

            if isFocused, let ln = line.referenceLineNumber {
                HStack(spacing: 10) {
                    Button {
                        PlumHaptics.soft()
                        onCite("\(file.path):\(ln)")
                    } label: {
                        Label("引用 \(file.shortName):\(ln) 到对话", systemImage: "quote.bubble")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(PlumColors.brand)
                    }
                    .buttonStyle(.plain)

                    Spacer()

                    PlumCopyIconButton(text: line.text, label: "复制行")
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .background(PlumColors.surfaceSunken)
            }
        }
    }

    private func loadDiff() async {
        isLoading = true
        errorText = nil
        do {
            let res = try await store.fetchDiff(key: key)
            diffResponse = res
            parsedFiles = UnifiedDiffParser.parse(res.observation.diff)
            if selectedIndex >= parsedFiles.count { selectedIndex = 0 }
        } catch {
            errorText = error.localizedDescription
        }
        isLoading = false
    }
}

// MARK: - Tab 2: Project Checks

private struct ChecksInspectorTab: View {
    let store: WorkspaceStore
    let key: RuntimeTaskKey
    @State private var snapshot: TaskChecksSnapshot?
    let onSendFix: (String) -> Void
    let onReloadDetail: () -> Void

    @State private var isRunning = false
    @State private var viewingLogItem: TaskCheckResult? = nil
    @State private var logContent = ""
    @State private var isLoadingLog = false

    init(
        store: WorkspaceStore,
        key: RuntimeTaskKey,
        initialSnapshot: TaskChecksSnapshot?,
        onSendFix: @escaping (String) -> Void,
        onReloadDetail: @escaping () -> Void
    ) {
        self.store = store
        self.key = key
        self._snapshot = State(initialValue: initialSnapshot)
        self.onSendFix = onSendFix
        self.onReloadDetail = onReloadDetail
    }

    private var failedItems: [TaskCheckResult] {
        (snapshot?.results ?? []).filter { !$0.passed && $0.skipped != true }
    }

    private var orderedResults: [TaskCheckResult] {
        (snapshot?.results ?? []).sorted { lhs, rhs in
            let lFail = !lhs.passed && lhs.skipped != true
            let rFail = !rhs.passed && rhs.skipped != true
            if lFail != rFail { return lFail }
            return lhs.name < rhs.name
        }
    }

    var body: some View {
        ScrollView {
            VStack(spacing: 16) {
                if let snap = snapshot {
                    PlumInsetGroup {
                        VStack(spacing: 0) {
                            ForEach(Array(orderedResults.enumerated()), id: \.element.id) { idx, item in
                                Button {
                                    viewingLogItem = item
                                    Task { await loadLog(resultId: item.id) }
                                } label: {
                                    HStack(spacing: 12) {
                                        Image(systemName: item.skipped == true ? "minus.circle" : (item.passed ? "checkmark.circle.fill" : "xmark.circle.fill"))
                                            .foregroundStyle(
                                                item.skipped == true ? PlumColors.textTertiary :
                                                item.passed ? PlumColors.success.raw : PlumColors.danger.raw
                                            )
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(item.name)
                                                .font(.subheadline.weight(.medium))
                                                .foregroundStyle(PlumColors.textPrimary)
                                            Text(item.command)
                                                .font(.caption2.monospaced())
                                                .foregroundStyle(PlumColors.textSecondary)
                                                .lineLimit(1)
                                        }
                                        Spacer()
                                        Text(PlumRelativeTime.duration(ms: item.durationMs))
                                            .font(.caption.monospacedDigit())
                                            .foregroundStyle(PlumColors.textTertiary)
                                        Image(systemName: "chevron.right")
                                            .font(.caption2)
                                            .foregroundStyle(PlumColors.textTertiary)
                                    }
                                    .padding(.horizontal, 14)
                                    .padding(.vertical, 12)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)

                                if idx < orderedResults.count - 1 {
                                    Divider().overlay(PlumColors.hairline).padding(.leading, 42)
                                }
                            }
                        }
                    }

                    if !failedItems.isEmpty {
                        PlumPrimaryButton("让主程修复失败项（\(failedItems.count)）", systemImage: "wrench.and.screwdriver") {
                            let names = failedItems.map(\.name).joined(separator: "、")
                            onSendFix("以下项目检查未通过（\(names)），请定位原因并修复后重新验证。")
                        }
                        PlumSecondaryButton(isRunning ? "重跑中…" : "仅重跑失败项", systemImage: "arrow.clockwise", tone: .warning) {
                            Task { await rerun(ids: failedItems.map(\.checkId)) }
                        }
                        .disabled(isRunning)
                    }

                    PlumSecondaryButton(isRunning ? "运行中…" : "重新运行全部检查", systemImage: "play.circle") {
                        Task { await rerun(ids: nil) }
                    }
                    .disabled(isRunning)

                    Text("上次运行：\(PlumRelativeTime.verbose(epochMs: snap.ranAt))")
                        .font(.caption)
                        .foregroundStyle(PlumColors.textTertiary)
                } else {
                    PlumEmptyView(
                        icon: "checkmark.shield",
                        title: "尚未运行项目检查",
                        subtitle: "检查结果仅作客观透明信号，不阻断交付。",
                        actionTitle: isRunning ? "运行中…" : "立即运行检查"
                    ) {
                        Task { await rerun(ids: nil) }
                    }
                }
            }
            .padding(PlumSpacing.lg)
        }
        .background(PlumColors.surfaceNavigator)
        .sheet(item: $viewingLogItem) { item in
            NavigationStack {
                ScrollView([.vertical, .horizontal]) {
                    if isLoadingLog {
                        ProgressView().padding(32)
                    } else {
                        Text(logContent.isEmpty ? (item.outputPreview ?? "无输出") : logContent)
                            .font(.system(size: 12, design: .monospaced))
                            .foregroundStyle(PlumColors.textPrimary)
                            .textSelection(.enabled)
                            .padding(PlumSpacing.lg)
                    }
                }
                .background(PlumColors.surfacePaper)
                .navigationTitle(item.name)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("关闭") { viewingLogItem = nil }
                    }
                    ToolbarItem(placement: .topBarTrailing) {
                        PlumCopyIconButton(text: logContent.isEmpty ? (item.outputPreview ?? "") : logContent)
                    }
                }
            }
            .presentationDetents([.medium, .large])
            .presentationCornerRadius(PlumRadius.sheet)
        }
    }

    private func rerun(ids: [String]?) async {
        isRunning = true
        defer { isRunning = false }
        do {
            let res = try await store.runChecks(key: key, checkIds: ids, forceFresh: true)
            snapshot = res.snapshot
            onReloadDetail()
            if res.snapshot.allPassed { PlumHaptics.success() } else { PlumHaptics.warning() }
        } catch {
            PlumHaptics.error()
            store.showBanner(error.localizedDescription, isError: true)
        }
    }

    private func loadLog(resultId: String) async {
        isLoadingLog = true
        logContent = (try? await store.fetchCheckLog(key: key, resultId: resultId)) ?? ""
        isLoadingLog = false
    }
}

// MARK: - Tab 3: Heterogeneous Model Review

private struct ReviewInspectorTab: View {
    let store: WorkspaceStore
    let key: RuntimeTaskKey
    @State private var report: ReviewReport?
    let currentCodeTreeHash: String?
    let onFixSelected: (String) -> Void
    let onReloadDetail: () -> Void

    @State private var selectedIds: Set<String> = []
    @State private var isRetrying = false

    init(
        store: WorkspaceStore,
        key: RuntimeTaskKey,
        initialReport: ReviewReport?,
        currentCodeTreeHash: String?,
        onFixSelected: @escaping (String) -> Void,
        onReloadDetail: @escaping () -> Void
    ) {
        self.store = store
        self.key = key
        self._report = State(initialValue: initialReport)
        self.currentCodeTreeHash = currentCodeTreeHash
        self.onFixSelected = onFixSelected
        self.onReloadDetail = onReloadDetail
    }

    private var isStale: Bool {
        guard let reviewed = report?.reviewedCodeTreeHash, let current = currentCodeTreeHash else { return false }
        return reviewed != current
    }

    var body: some View {
        ScrollView {
            VStack(spacing: 14) {
                if let report {
                    PlumInsetGroup {
                        VStack(alignment: .leading, spacing: 8) {
                            HStack {
                                Text(report.reviewerModel)
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(PlumColors.textPrimary)
                                Spacer()
                                PlumBadge(
                                    isStale ? "快照已过期" : (report.evidence?.coverage == "partial" ? "部分覆盖" : "全量覆盖"),
                                    tone: isStale ? .warning : .info
                                )
                            }
                            Text(report.summary)
                                .font(.subheadline)
                                .foregroundStyle(PlumColors.textSecondary)
                                .lineSpacing(3)
                        }
                        .padding(16)
                    }

                    if let findings = report.findings, !findings.isEmpty {
                        PlumSectionHeader("审查发现（默认仅预选高风险项）", count: findings.count)
                        ForEach(findings) { finding in
                            findingRow(reportId: report.id, finding: finding)
                        }

                        if !selectedIds.isEmpty {
                            PlumPrimaryButton("让主程修复勾选建议（\(selectedIds.count)）", systemImage: "wand.and.stars") {
                                let chosen = findings.filter { selectedIds.contains($0.id) }
                                let bullets = chosen.map { "- [\($0.severity)] \($0.title)\($0.suggestion.map { "：\($0)" } ?? "")" }
                                onFixSelected("请处理以下模型审查问题（优先最简可逆方案）：\n" + bullets.joined(separator: "\n"))
                            }
                        }
                    } else if !report.markdown.isEmpty {
                        PlumInsetGroup {
                            PlumMarkdownView(report.markdown, compact: true)
                                .padding(16)
                        }
                    }

                    PlumSecondaryButton(isRetrying ? "发起中…" : "重新发起模型审查", systemImage: "arrow.clockwise") {
                        Task {
                            isRetrying = true
                            try? await store.retryReview(key: key)
                            onReloadDetail()
                            isRetrying = false
                        }
                    }
                    .disabled(isRetrying)
                } else {
                    PlumEmptyView(
                        icon: "sparkles",
                        title: "暂无模型审查报告",
                        subtitle: "按需手动触发异构模型独立审查风险与边界条件。",
                        actionTitle: isRetrying ? "发起中…" : "发起模型审查"
                    ) {
                        Task {
                            isRetrying = true
                            try? await store.retryReview(key: key)
                            onReloadDetail()
                            isRetrying = false
                        }
                    }
                }
            }
            .padding(PlumSpacing.lg)
        }
        .background(PlumColors.surfaceNavigator)
        .onAppear {
            if let findings = report?.findings {
                selectedIds = Set(
                    findings
                        .filter { $0.severity.lowercased() == "high" && $0.disposition != "waived" }
                        .map(\.id)
                )
            }
        }
    }

    private func findingRow(reportId: String, finding: ReviewFinding) -> some View {
        let isWaived = finding.disposition == "waived"
        let selected = selectedIds.contains(finding.id)
        let sevTone: PlumTone = finding.severity.lowercased() == "high" ? .danger : (finding.severity.lowercased() == "medium" ? .warning : .muted)

        return PlumInsetGroup {
            VStack(alignment: .leading, spacing: 8) {
                HStack(alignment: .top, spacing: 10) {
                    Button {
                        PlumHaptics.selection()
                        if selected { selectedIds.remove(finding.id) } else { selectedIds.insert(finding.id) }
                    } label: {
                        Image(systemName: selected ? "checkmark.square.fill" : "square")
                            .font(.body)
                            .foregroundStyle(selected ? PlumColors.brand : PlumColors.textTertiary)
                    }
                    .buttonStyle(.plain)
                    .disabled(isWaived)

                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 6) {
                            PlumBadge(finding.severity.uppercased(), tone: sevTone)
                            if isWaived { PlumBadge("已豁免", tone: .muted) }
                            Spacer()
                            Button(isWaived ? "恢复" : "豁免") {
                                Task {
                                    let nextDisp = isWaived ? "open" : "waived"
                                    if let updated = try? await store.updateReviewFinding(
                                        key: key,
                                        reviewId: reportId,
                                        findingId: finding.id,
                                        disposition: nextDisp,
                                        reason: isWaived ? nil : "移动端确认可接受"
                                    ) {
                                        report = updated.state.latestReview
                                        if nextDisp == "waived" { selectedIds.remove(finding.id) }
                                        PlumHaptics.light()
                                    }
                                }
                            }
                            .font(.caption.weight(.medium))
                            .foregroundStyle(PlumColors.textSecondary)
                        }

                        Text(finding.title)
                            .font(.subheadline.weight(.semibold))
                            .strikethrough(isWaived)
                            .foregroundStyle(isWaived ? PlumColors.textTertiary : PlumColors.textPrimary)

                        if let detail = finding.detail, !detail.isEmpty {
                            Text(detail).font(.caption).foregroundStyle(PlumColors.textSecondary)
                        }
                        if let sug = finding.suggestion, !sug.isEmpty {
                            Text("建议：\(sug)").font(.caption).foregroundStyle(PlumColors.brand)
                        }
                    }
                }
            }
            .padding(14)
        }
    }
}

// MARK: - Tab 4: Plan Document Reader & Editor (`plan.md`)

private struct PlanInspectorTab: View {
    let store: WorkspaceStore
    let key: RuntimeTaskKey
    @State private var markdown: String
    let onQuoteStep: (String) -> Void
    let onExecutePlan: () -> Void

    @State private var isEditing = false
    @State private var isSaving = false
    @State private var showExecuteConfirm = false

    init(
        store: WorkspaceStore,
        key: RuntimeTaskKey,
        initialMarkdown: String,
        onQuoteStep: @escaping (String) -> Void,
        onExecutePlan: @escaping () -> Void
    ) {
        self.store = store
        self.key = key
        self._markdown = State(initialValue: initialMarkdown)
        self.onQuoteStep = onQuoteStep
        self.onExecutePlan = onExecutePlan
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text("plan.md")
                    .font(.caption.monospaced())
                    .foregroundStyle(PlumColors.textSecondary)
                Spacer()
                if isEditing {
                    Button(isSaving ? "保存中…" : "保存") {
                        savePlan()
                    }
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(PlumColors.brand)
                    .disabled(isSaving)
                } else {
                    Button("编辑") { isEditing = true }
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(PlumColors.brand)
                }
            }
            .padding(.horizontal, PlumSpacing.lg)
            .padding(.vertical, 8)

            Divider().overlay(PlumColors.hairline)

            if isEditing {
                TextEditor(text: $markdown)
                    .font(.system(.subheadline, design: .monospaced))
                    .padding(PlumSpacing.md)
            } else if markdown.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                PlumEmptyView(
                    icon: "doc.text",
                    title: "暂无实施计划",
                    subtitle: "在对话中切换 Plan 模式让 Agent 起草方案，或点击右上角手动编写。",
                    actionTitle: "新建方案"
                ) {
                    isEditing = true
                }
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 18) {
                        PlumMarkdownView(markdown)

                        HStack(spacing: 10) {
                            PlumSecondaryButton("引用方案到对话", systemImage: "quote.bubble") {
                                onQuoteStep("plan.md")
                            }
                            PlumPrimaryButton("按方案实施", systemImage: "play.fill") {
                                showExecuteConfirm = true
                            }
                        }
                        .padding(.top, 8)
                    }
                    .padding(PlumSpacing.lg)
                }
            }
        }
        .alert("确认按当前方案实施？", isPresented: $showExecuteConfirm) {
            Button("取消", role: .cancel) {}
            Button("开始实施") { onExecutePlan() }
        } message: {
            Text("将切换至 Auto 模式并向主程发送明确实施指令。")
        }
    }

    private func savePlan() {
        isSaving = true
        Task {
            do {
                try await store.savePlan(key: key, markdown: markdown)
                PlumHaptics.success()
                isEditing = false
            } catch {
                PlumHaptics.error()
                store.showBanner(error.localizedDescription, isError: true)
            }
            isSaving = false
        }
    }
}

// MARK: - Tab 5: Run History & On-Demand Tool Traces

private struct RunsInspectorTab: View {
    let store: WorkspaceStore
    let key: RuntimeTaskKey
    let runs: [AgentRunRecord]
    let onRetried: () -> Void

    @State private var selectedRun: AgentRunRecord? = nil
    @State private var traceEvents: [RunTraceEventItem] = []
    @State private var rawLog: String? = nil
    @State private var isLoadingTrace = false

    var body: some View {
        ScrollView {
            LazyVStack(spacing: 12) {
                if runs.isEmpty {
                    PlumEmptyView(
                        icon: "clock",
                        title: "暂无运行记录",
                        subtitle: "发送指令后，每轮模型调用、耗时与工具轨迹都会记录于此。"
                    )
                } else {
                    ForEach(runs.reversed()) { run in
                        runRow(run)
                    }
                }
            }
            .padding(PlumSpacing.lg)
        }
        .background(PlumColors.surfaceNavigator)
        .sheet(item: $selectedRun) { run in
            NavigationStack {
                ScrollView {
                    VStack(alignment: .leading, spacing: 12) {
                        if isLoadingTrace {
                            ProgressView().frame(maxWidth: .infinity).padding(.top, 36)
                        } else {
                            if !traceEvents.isEmpty {
                                PlumSectionHeader("工具调用轨迹", count: traceEvents.count)
                                ForEach(traceEvents) { ev in
                                    PlumInsetGroup {
                                        VStack(alignment: .leading, spacing: 6) {
                                            HStack {
                                                Text(ev.toolName ?? ev.type)
                                                    .font(.caption.monospaced().weight(.semibold))
                                                    .foregroundStyle(ev.isError == true ? PlumColors.danger.text : PlumColors.brand)
                                                Spacer()
                                                if let ms = ev.durationMs {
                                                    Text(PlumRelativeTime.duration(ms: ms))
                                                        .font(.caption2.monospacedDigit())
                                                        .foregroundStyle(PlumColors.textTertiary)
                                                }
                                            }
                                            if let sum = ev.summary ?? ev.text ?? ev.message, !sum.isEmpty {
                                                Text(sum)
                                                    .font(.caption)
                                                    .foregroundStyle(PlumColors.textPrimary)
                                                    .textSelection(.enabled)
                                            }
                                            if let out = ev.output, !out.isEmpty {
                                                ScrollView(.horizontal, showsIndicators: false) {
                                                    Text(String(out.prefix(1200)))
                                                        .font(.system(size: 11, design: .monospaced))
                                                        .foregroundStyle(PlumColors.textSecondary)
                                                        .textSelection(.enabled)
                                                }
                                                .padding(8)
                                                .background(PlumColors.surfaceSunken, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                                            }
                                        }
                                        .padding(12)
                                    }
                                }
                            }

                            if let rawLog, !rawLog.isEmpty {
                                PlumSectionHeader("原始日志")
                                PlumInsetGroup {
                                    ScrollView(.horizontal) {
                                        Text(rawLog)
                                            .font(.system(size: 11, design: .monospaced))
                                            .foregroundStyle(PlumColors.textPrimary)
                                            .textSelection(.enabled)
                                            .padding(12)
                                    }
                                }
                            }
                        }
                    }
                    .padding(PlumSpacing.lg)
                }
                .background(PlumColors.surfaceNavigator)
                .navigationTitle(run.effectiveModel ?? run.model)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("关闭") { selectedRun = nil }
                    }
                }
            }
            .presentationDetents([.large])
            .presentationCornerRadius(PlumRadius.sheet)
        }
    }

    private func runRow(_ run: AgentRunRecord) -> some View {
        let tone: PlumTone = {
            switch run.status {
            case "succeeded", "completed": return .success
            case "failed", "error": return .danger
            case "cancelled": return .muted
            default: return .info
            }
        }()

        return PlumInsetGroup {
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Text(run.effectiveModel ?? run.model)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(PlumColors.textPrimary)
                        .lineLimit(1)
                    Spacer()
                    PlumBadge(run.status, tone: tone)
                }

                HStack(spacing: 10) {
                    Text(PlumRelativeTime.duration(ms: run.durationMs))
                    if let tools = run.toolCallsCount {
                        Text("\(tools) 工具")
                    }
                    if let cost = run.cost, cost.apiCostUsd > 0 {
                        Text(String(format: "$%.3f", cost.apiCostUsd))
                    }
                    Spacer()
                    Text(PlumRelativeTime.short(epochMs: run.startedAt))
                }
                .font(.caption.monospacedDigit())
                .foregroundStyle(PlumColors.textSecondary)

                if let err = run.errorSummary, !err.isEmpty {
                    Text(err)
                        .font(.caption)
                        .foregroundStyle(PlumColors.danger.text)
                        .padding(8)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(PlumColors.danger.soft, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                }

                HStack(spacing: 8) {
                    PlumSecondaryButton("查看轨迹与日志", systemImage: "list.bullet.indent") {
                        selectedRun = run
                        Task { await loadTrace(runId: run.id) }
                    }
                    if run.status == "failed" || run.status == "error" {
                        PlumSecondaryButton("重试", systemImage: "arrow.clockwise", tone: .warning) {
                            Task {
                                try? await store.retryReview(key: key)
                                onRetried()
                            }
                        }
                        .frame(width: 96)
                    }
                }
            }
            .padding(14)
        }
    }

    private func loadTrace(runId: String) async {
        isLoadingTrace = true
        traceEvents = []
        rawLog = nil
        async let tr = try? store.fetchRunTrace(key: key, runId: runId)
        async let lg = try? store.fetchRunLog(key: key, runId: runId)
        let (traceRes, logRes) = await (tr, lg)
        traceEvents = traceRes?.events ?? []
        rawLog = logRes
        isLoadingTrace = false
    }
}

// MARK: - Tab 6: Read-Only Repo / Scratch Files & Sandbox Preview Status

private struct FilesInspectorTab: View {
    let store: WorkspaceStore
    let key: RuntimeTaskKey
    let isGeneral: Bool

    @State private var query = ""
    @State private var repoFiles: [String] = []
    @State private var scratchFiles: [ScratchFileEntry] = []
    @State private var previewInfo: SandboxPreviewInfo? = nil
    @State private var selectedPath: String? = nil
    @State private var fileContent = ""
    @State private var isLoadingFile = false

    var body: some View {
        List {
            if !isGeneral, let preview = previewInfo {
                Section("沙箱预览状态") {
                    HStack(spacing: 10) {
                        Circle()
                            .fill(preview.state == "running" ? PlumColors.success.raw : PlumColors.textTertiary)
                            .frame(width: 8, height: 8)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(preview.state == "running" ? "预览服务运行中" : "预览未启动")
                                .font(.subheadline.weight(.medium))
                            if let url = preview.url, !url.isEmpty {
                                Text(url).font(.caption.monospaced()).foregroundStyle(PlumColors.brand)
                            }
                        }
                    }
                    .listRowBackground(PlumColors.surfacePaper)
                }
            }

            Section(isGeneral ? "临时产物文件（只读）" : "工作区文件（只读）") {
                if !isGeneral {
                    TextField("按路径关键字过滤…", text: $query)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .listRowBackground(PlumColors.surfacePaper)
                }

                if isGeneral {
                    if scratchFiles.isEmpty {
                        Text("暂无生成文件").font(.footnote).foregroundStyle(PlumColors.textSecondary)
                            .listRowBackground(PlumColors.surfacePaper)
                    } else {
                        ForEach(scratchFiles) { f in
                            Button {
                                selectedPath = f.path
                                Task { await openScratch(path: f.path) }
                            } label: {
                                Text(f.name ?? f.path)
                                    .font(.caption.monospaced())
                                    .foregroundStyle(PlumColors.textPrimary)
                            }
                            .listRowBackground(PlumColors.surfacePaper)
                        }
                    }
                } else {
                    ForEach(repoFiles, id: \.self) { path in
                        Button {
                            selectedPath = path
                            Task { await openRepoFile(path: path) }
                        } label: {
                            Text(path)
                                .font(.caption.monospaced())
                                .foregroundStyle(PlumColors.textPrimary)
                                .lineLimit(1)
                                .truncationMode(.middle)
                        }
                        .listRowBackground(PlumColors.surfacePaper)
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(PlumColors.surfaceNavigator)
        .task(id: query) {
            await refreshList()
        }
        .sheet(isPresented: Binding(get: { selectedPath != nil }, set: { if !$0 { selectedPath = nil } })) {
            NavigationStack {
                ScrollView([.vertical, .horizontal]) {
                    if isLoadingFile {
                        ProgressView().padding(32)
                    } else {
                        let lang = selectedPath.flatMap { PlumSyntaxHighlighter.language(forPath: $0) }
                        Text(PlumSyntaxHighlighter.highlight(fileContent, language: lang))
                            .font(.system(size: 12, design: .monospaced))
                            .textSelection(.enabled)
                            .padding(PlumSpacing.lg)
                    }
                }
                .background(PlumColors.surfacePaper)
                .navigationTitle(selectedPath.map { ($0 as NSString).lastPathComponent } ?? "文件预览")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("关闭") { selectedPath = nil }
                    }
                    ToolbarItem(placement: .topBarTrailing) {
                        PlumCopyIconButton(text: fileContent)
                    }
                }
            }
            .presentationDetents([.large])
            .presentationCornerRadius(PlumRadius.sheet)
        }
    }

    private func refreshList() async {
        if isGeneral {
            scratchFiles = (try? await store.fetchScratchFiles(key: key)) ?? []
        } else {
            async let f = try? store.fetchTaskFiles(key: key, query: query)
            async let p = try? store.fetchPreviewStatus(key: key)
            let (files, prev) = await (f, p)
            repoFiles = files ?? []
            previewInfo = prev
        }
    }

    private func openRepoFile(path: String) async {
        isLoadingFile = true
        let res = try? await store.fetchRepoFile(key: key, path: path)
        fileContent = res?.isBinary == true ? "二进制文件不支持文本预览" : (res?.content ?? "无法读取文件内容")
        isLoadingFile = false
    }

    private func openScratch(path: String) async {
        isLoadingFile = true
        let res = try? await store.fetchScratchFileContent(key: key, path: path)
        fileContent = res?.content ?? "无法读取文件内容"
        isLoadingFile = false
    }
}
