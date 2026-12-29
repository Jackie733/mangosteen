import MangosteenDesignSystem
import MangosteenProtocol
import SwiftUI

/// Screen #10: Single-Column Mobile Diff Viewer with file chips, virtualized `LazyVStack`,
/// exact old/new line numbers, horizontal scroll for long lines, and 1-tap line citation.
struct DiffViewerView: View {
    @Environment(\.dismiss) private var dismiss
    let appModel: AppModel
    let key: RuntimeTaskKey
    var onCiteLine: (String) -> Void

    @State private var diffResponse: TaskDiffResponse? = nil
    @State private var parsedFiles: [ParsedFileDiff] = []
    @State private var selectedFilePath: String? = nil
    @State private var isLoading = false
    @State private var errorText: String? = nil

    private var activeFile: ParsedFileDiff? {
        if let selectedFilePath, let match = parsedFiles.first(where: { $0.path == selectedFilePath }) {
            return match
        }
        return parsedFiles.first
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                if !parsedFiles.isEmpty {
                    fileSelectorStrip
                }

                if isLoading && parsedFiles.isEmpty {
                    Spacer()
                    ProgressView("加载代码改动 Diff…")
                    Spacer()
                } else if let errorText, parsedFiles.isEmpty {
                    ScrollView {
                        PlumEmptyState(icon: "exclamationmark.triangle", title: "加载失败", subtitle: errorText, actionTitle: "重试") {
                            Task { await loadDiff() }
                        }
                        .padding()
                    }
                } else if let file = activeFile {
                    VStack(spacing: 0) {
                        HStack {
                            Text(file.path)
                                .font(.caption.monospaced())
                                .foregroundStyle(PlumColors.textPrimary)
                                .lineLimit(1)
                                .truncationMode(.middle)
                            Spacer()
                            Text("+\(file.additions)")
                                .font(.caption.monospacedDigit().weight(.semibold))
                                .foregroundStyle(PlumColors.statusGood)
                            Text("-\(file.deletions)")
                                .font(.caption.monospacedDigit().weight(.semibold))
                                .foregroundStyle(PlumColors.statusDanger)
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 8)
                        .background(PlumColors.paper)
                        .overlay(alignment: .bottom) { Divider() }

                        ScrollView([.vertical, .horizontal]) {
                            LazyVStack(alignment: .leading, spacing: 0) {
                                ForEach(file.lines) { line in
                                    diffLineRow(file: file, line: line)
                                }
                            }
                            .padding(.vertical, 6)
                        }
                        .background(PlumColors.canvas)

                        if diffResponse?.observation.diffTruncated == true {
                            Text("提示：完整 Diff 较大已截断，可在电脑端查看全量对比。")
                                .font(.caption2)
                                .foregroundStyle(PlumColors.statusWarning)
                                .padding(8)
                                .frame(maxWidth: .infinity)
                                .background(PlumColors.statusWarningSoft)
                        }
                    }
                } else {
                    ScrollView {
                        PlumEmptyState(
                            icon: "checkmark.circle",
                            title: "当前工作区没有代码改动",
                            subtitle: "Agent 修改文件后，这里会以单列模式展示逐行增删对比，点击任意行号即可引用回对话。"
                        )
                        .padding()
                    }
                }
            }
            .background(PlumColors.canvas.ignoresSafeArea())
            .navigationTitle("代码 Diff")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
                ToolbarItem(placement: .primaryAction) {
                    Button {
                        Task { await loadDiff() }
                    } label: {
                        Image(systemName: "arrow.clockwise")
                    }
                }
            }
            .task {
                await loadDiff()
            }
        }
    }

    private var fileSelectorStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(parsedFiles) { file in
                    let selected = file.path == activeFile?.path
                    Button {
                        selectedFilePath = file.path
                    } label: {
                        HStack(spacing: 4) {
                            Text(file.shortName)
                                .font(.caption.monospaced().weight(selected ? .semibold : .regular))
                            Text("+\(file.additions)/-\(file.deletions)")
                                .font(.caption2.monospacedDigit())
                                .opacity(0.8)
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(selected ? PlumColors.brand : PlumColors.paper)
                        .foregroundStyle(selected ? PlumColors.brandOnSolid : PlumColors.textPrimary)
                        .clipShape(Capsule())
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
        }
        .background(PlumColors.canvas)
        .overlay(alignment: .bottom) { Divider() }
    }

    private func diffLineRow(file: ParsedFileDiff, line: ParsedDiffLine) -> some View {
        let bgColor: Color = {
            switch line.kind {
            case .addition: return PlumColors.statusGoodSoft
            case .deletion: return PlumColors.statusDangerSoft
            case .hunkHeader: return PlumColors.statusInfoSoft
            case .context: return Color.clear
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

        return HStack(spacing: 0) {
            Button {
                if let ln = line.referenceLineNumber {
                    onCiteLine("\(file.path):\(ln)")
                }
            } label: {
                HStack(spacing: 4) {
                    Text(line.oldLine.map(String.init) ?? "")
                        .frame(width: 34, alignment: .trailing)
                    Text(line.newLine.map(String.init) ?? "")
                        .frame(width: 34, alignment: .trailing)
                }
                .font(.system(size: 11, design: .monospaced))
                .foregroundStyle(PlumColors.textMuted)
                .padding(.horizontal, 6)
            }
            .buttonStyle(.plain)
            .disabled(line.referenceLineNumber == nil)

            Text(prefix)
                .font(.system(size: 12, weight: .bold, design: .monospaced))
                .foregroundStyle(
                    line.kind == .addition ? PlumColors.statusGood :
                    line.kind == .deletion ? PlumColors.statusDanger : PlumColors.textMuted
                )
                .frame(width: 14)

            Text(line.text)
                .font(.system(size: 12, design: .monospaced))
                .foregroundStyle(PlumColors.textPrimary)
                .fixedSize(horizontal: true, vertical: false)
                .padding(.trailing, 16)
        }
        .padding(.vertical, 2)
        .frame(minWidth: 380, alignment: .leading)
        .background(bgColor)
    }

    private func loadDiff() async {
        isLoading = true
        errorText = nil
        do {
            let res = try await appModel.fetchDiff(key: key)
            diffResponse = res
            parsedFiles = UnifiedDiffParser.parse(res.observation.diff)
            if selectedFilePath == nil {
                selectedFilePath = parsedFiles.first?.path
            }
        } catch {
            errorText = error.localizedDescription
        }
        isLoading = false
    }
}

/// Screen #11: Project Checks Panel (transparent signals, log modal, failed-only rerun, 1-tap fix prompt).
struct ChecksPanelView: View {
    @Environment(\.dismiss) private var dismiss
    let appModel: AppModel
    let key: RuntimeTaskKey
    @State private var snapshot: TaskChecksSnapshot?
    var onSendFixToAgent: (String) -> Void

    @State private var isRunningChecks = false
    @State private var viewingLogItem: TaskCheckResult? = nil
    @State private var logContent: String = ""
    @State private var isLoadingLog = false

    init(
        appModel: AppModel,
        key: RuntimeTaskKey,
        snapshot: TaskChecksSnapshot?,
        onSendFixToAgent: @escaping (String) -> Void
    ) {
        self.appModel = appModel
        self.key = key
        self._snapshot = State(initialValue: snapshot)
        self.onSendFixToAgent = onSendFixToAgent
    }

    private var failedResults: [TaskCheckResult] {
        (snapshot?.results ?? []).filter { !$0.passed && $0.skipped != true }
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 14) {
                    if let snap = snapshot {
                        PlumCard {
                            HStack(spacing: 12) {
                                PlumGlyph(
                                    snap.allPassed ? "checkmark.circle.fill" : "xmark.octagon.fill",
                                    tone: snap.allPassed ? .good : .danger,
                                    size: 40
                                )
                                VStack(alignment: .leading, spacing: 3) {
                                    Text(snap.allPassed ? "全部检查已通过" : "\(failedResults.count) 项检查未通过")
                                        .font(.headline)
                                    Text("运行于 \(PlumRelativeTime.format(epochMs: snap.ranAt))")
                                        .font(.caption)
                                        .foregroundStyle(PlumColors.textMuted)
                                }
                                Spacer()
                            }
                            .padding(16)
                        }

                        PlumCard {
                            VStack(spacing: 0) {
                                ForEach(Array(snap.results.enumerated()), id: \.element.id) { idx, item in
                                    Button {
                                        viewingLogItem = item
                                        Task { await loadLog(resultId: item.id) }
                                    } label: {
                                        HStack(spacing: 10) {
                                            Image(systemName: item.skipped == true ? "minus.circle" : (item.passed ? "checkmark.circle.fill" : "xmark.circle.fill"))
                                                .foregroundStyle(
                                                    item.skipped == true ? PlumColors.textMuted :
                                                    item.passed ? PlumColors.statusGood : PlumColors.statusDanger
                                                )
                                            VStack(alignment: .leading, spacing: 2) {
                                                Text(item.name)
                                                    .font(.subheadline.weight(.semibold))
                                                    .foregroundStyle(PlumColors.textPrimary)
                                                Text(item.command)
                                                    .font(.caption2.monospaced())
                                                    .foregroundStyle(PlumColors.textMuted)
                                                    .lineLimit(1)
                                            }
                                            Spacer()
                                            Text(PlumRelativeTime.formatDuration(ms: item.durationMs))
                                                .font(.caption2.monospacedDigit())
                                                .foregroundStyle(PlumColors.textMuted)
                                            Image(systemName: "chevron.right")
                                                .font(.caption2)
                                                .foregroundStyle(PlumColors.textMuted)
                                        }
                                        .padding(14)
                                        .contentShape(Rectangle())
                                    }
                                    .buttonStyle(.plain)

                                    if idx < snap.results.count - 1 {
                                        Divider().padding(.leading, 40)
                                    }
                                }
                            }
                        }

                        if !failedResults.isEmpty {
                            PlumPrimaryButton("让主程修复失败检查", systemImage: "wrench.and.screwdriver.fill") {
                                let names = failedResults.map(\.name).joined(separator: "、")
                                onSendFixToAgent("以下项目检查未通过（\(names)），请定位原因并修复后重新验证。")
                            }
                            PlumSoftButton(
                                isRunningChecks ? "正在重跑…" : "仅重跑失败项",
                                systemImage: "arrow.clockwise",
                                tone: .warning
                            ) {
                                Task { await rerun(checkIds: failedResults.map(\.checkId)) }
                            }
                            .disabled(isRunningChecks)
                        }

                        PlumSoftButton(
                            isRunningChecks ? "运行中…" : "重新运行全部检查",
                            systemImage: "play.circle",
                            tone: .brand
                        ) {
                            Task { await rerun(checkIds: nil) }
                        }
                        .disabled(isRunningChecks)
                    } else {
                        PlumEmptyState(
                            icon: "checkmark.shield",
                            title: "尚未运行项目检查",
                            subtitle: "点击下方按钮在电脑端沙箱运行项目配置的测试、类型检查或 Lint 命令。",
                            actionTitle: isRunningChecks ? "运行中…" : "立即运行检查"
                        ) {
                            Task { await rerun(checkIds: nil) }
                        }
                    }
                }
                .padding()
            }
            .background(PlumColors.canvas.ignoresSafeArea())
            .navigationTitle("项目检查")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
            }
            .sheet(item: $viewingLogItem) { item in
                NavigationStack {
                    ScrollView([.vertical, .horizontal]) {
                        if isLoadingLog {
                            ProgressView("加载日志…").padding(30)
                        } else {
                            Text(logContent.isEmpty ? (item.outputPreview ?? "无输出") : logContent)
                                .font(.system(.caption, design: .monospaced))
                                .textSelection(.enabled)
                                .padding()
                        }
                    }
                    .navigationTitle(item.name)
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button("关闭") { viewingLogItem = nil }
                        }
                    }
                }
            }
        }
    }

    private func rerun(checkIds: [String]?) async {
        isRunningChecks = true
        do {
            let res = try await appModel.runChecks(key: key, checkIds: checkIds, forceFresh: true)
            snapshot = res.snapshot
            appModel.showToast(res.snapshot.allPassed ? "检查全部通过" : "检查运行完成，存在失败项")
        } catch {
            appModel.showToast(error.localizedDescription)
        }
        isRunningChecks = false
    }

    private func loadLog(resultId: String) async {
        isLoadingLog = true
        logContent = (try? await appModel.fetchCheckLog(key: key, resultId: resultId)) ?? ""
        isLoadingLog = false
    }
}

/// Screen #12: Heterogeneous Model Review Report (coverage badge, auto-preselect ONLY `high`,
/// 1-tap waive disposition, and 1-tap send selected suggestions to main agent).
struct ReviewReportView: View {
    @Environment(\.dismiss) private var dismiss
    let appModel: AppModel
    let key: RuntimeTaskKey
    @State private var report: ReviewReport?
    let currentCodeTreeHash: String?
    var onFixSelectedFindings: (String) -> Void

    @State private var selectedFindingIds: Set<String> = []
    @State private var isRetrying = false

    init(
        appModel: AppModel,
        key: RuntimeTaskKey,
        report: ReviewReport?,
        currentCodeTreeHash: String?,
        onFixSelectedFindings: @escaping (String) -> Void
    ) {
        self.appModel = appModel
        self.key = key
        self._report = State(initialValue: report)
        self.currentCodeTreeHash = currentCodeTreeHash
        self.onFixSelectedFindings = onFixSelectedFindings
    }

    private var isStale: Bool {
        guard let reviewed = report?.reviewedCodeTreeHash, let current = currentCodeTreeHash else { return false }
        return reviewed != current
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 14) {
                    if let report {
                        PlumCard {
                            VStack(alignment: .leading, spacing: 10) {
                                HStack {
                                    PlumGlyph("sparkles", tone: report.verdict == "pass" ? .good : .warning, size: 36)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text("审查模型：\(report.reviewerModel)")
                                            .font(.subheadline.weight(.semibold))
                                        Text(PlumRelativeTime.format(epochMs: report.reviewedAt))
                                            .font(.caption)
                                            .foregroundStyle(PlumColors.textMuted)
                                    }
                                    Spacer()
                                    PlumStatusTag(isStale ? "快照已过期" : (report.evidence?.coverage ?? report.verdict), tone: isStale ? .warning : .info)
                                }
                                Text(report.summary)
                                    .font(.subheadline)
                                    .foregroundStyle(PlumColors.textPrimary)
                            }
                            .padding(16)
                        }

                        if let findings = report.findings, !findings.isEmpty {
                            PlumSectionHeader("审查发现（默认仅预选高风险项）", trailing: "\(findings.count) 项")
                            ForEach(findings) { finding in
                                findingCard(reportId: report.id, finding: finding)
                            }

                            if !selectedFindingIds.isEmpty {
                                PlumPrimaryButton("按勾选建议让主程修复（\(selectedFindingIds.count) 项）", systemImage: "wand.and.stars") {
                                    let chosen = findings.filter { selectedFindingIds.contains($0.id) }
                                    let bullets = chosen.map { "- [\($0.severity)] \($0.title)\($0.suggestion.map { "：\($0)" } ?? "")" }
                                    onFixSelectedFindings("请处理以下模型审查问题：\n" + bullets.joined(separator: "\n"))
                                }
                            }
                        } else if !report.markdown.isEmpty {
                            PlumCard {
                                PlumMarkdownView(report.markdown).padding(16)
                            }
                        }

                        PlumSoftButton(isRetrying ? "触发中…" : "重新发起模型审查", systemImage: "arrow.clockwise", tone: .brand) {
                            Task {
                                isRetrying = true
                                try? await appModel.retryReview(key: key)
                                appModel.showToast("已重新发起模型审查")
                                isRetrying = false
                                dismiss()
                            }
                        }
                        .disabled(isRetrying)
                    } else {
                        PlumEmptyState(
                            icon: "sparkles.rectangle.stack",
                            title: "暂无模型审查报告",
                            subtitle: "代码完成后可触发异构模型独立审查风险与边界条件。",
                            actionTitle: isRetrying ? "发起中…" : "立即发起审查"
                        ) {
                            Task {
                                isRetrying = true
                                try? await appModel.retryReview(key: key)
                                appModel.showToast("已发起模型审查")
                                isRetrying = false
                                dismiss()
                            }
                        }
                    }
                }
                .padding()
            }
            .background(PlumColors.canvas.ignoresSafeArea())
            .navigationTitle("模型审查")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
            }
            .onAppear {
                // Strictly preselect ONLY open `high` severity findings
                if let findings = report?.findings {
                    selectedFindingIds = Set(
                        findings
                            .filter { $0.severity.lowercased() == "high" && $0.disposition != "waived" }
                            .map(\.id)
                    )
                }
            }
        }
    }

    private func findingCard(reportId: String, finding: ReviewFinding) -> some View {
        let isWaived = finding.disposition == "waived"
        let isSelected = selectedFindingIds.contains(finding.id)
        let sevTone: PlumTone = finding.severity.lowercased() == "high" ? .danger : (finding.severity.lowercased() == "medium" ? .warning : .muted)

        return PlumCard {
            VStack(alignment: .leading, spacing: 8) {
                HStack(alignment: .top, spacing: 10) {
                    Button {
                        if isSelected { selectedFindingIds.remove(finding.id) } else { selectedFindingIds.insert(finding.id) }
                    } label: {
                        Image(systemName: isSelected ? "checkmark.square.fill" : "square")
                            .foregroundStyle(isSelected ? PlumColors.brand : PlumColors.textMuted)
                    }
                    .disabled(isWaived)

                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 6) {
                            PlumStatusTag(finding.severity.uppercased(), tone: sevTone)
                            if isWaived { PlumStatusTag("已豁免", tone: .muted) }
                            Spacer()
                        }
                        Text(finding.title)
                            .font(.subheadline.weight(.semibold))
                            .strikethrough(isWaived)
                            .foregroundStyle(isWaived ? PlumColors.textMuted : PlumColors.textPrimary)
                        if let detail = finding.detail, !detail.isEmpty {
                            Text(detail).font(.caption).foregroundStyle(PlumColors.textMuted)
                        }
                        if let sug = finding.suggestion, !sug.isEmpty {
                            Text("建议：\(sug)").font(.caption).foregroundStyle(PlumColors.brand)
                        }
                    }
                }

                HStack {
                    Spacer()
                    Button(isWaived ? "恢复关注" : "豁免此项") {
                        Task {
                            let nextDisp = isWaived ? "open" : "waived"
                            if let updated = try? await appModel.updateReviewFinding(
                                key: key,
                                reviewId: reportId,
                                findingId: finding.id,
                                disposition: nextDisp,
                                reason: isWaived ? nil : "移动端确认可接受风险"
                            ) {
                                report = updated.state.latestReview
                                if nextDisp == "waived" { selectedFindingIds.remove(finding.id) }
                            }
                        }
                    }
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(PlumColors.textMuted)
                }
            }
            .padding(14)
        }
    }
}
