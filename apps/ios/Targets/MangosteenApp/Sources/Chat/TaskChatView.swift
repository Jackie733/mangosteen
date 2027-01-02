import MangosteenDesignSystem
import MangosteenProtocol
import PhotosUI
import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// Core Mobile Task Conversation Surface.
///
/// Embodies ChatGPT's clean full-bleed paper typography, Claude Code's `@` file mentions and
/// first-class Artifact cards, and Antigravity's in-context Composer Morphing + 60Hz stream isolation.
struct TaskChatView: View {
    enum ActiveSheet: Identifiable {
        case workbench(initialTab: WorkbenchTab)
        case delivery
        case handoff
        case promote
        case securityBoundary
        case editQueued(QueuedTurn)
        case asyncQuestions(title: String, fields: [ElicitationField])

        var id: String {
            switch self {
            case .workbench(let tab): return "wb-\(tab.rawValue)"
            case .delivery: return "delivery"
            case .handoff: return "handoff"
            case .promote: return "promote"
            case .securityBoundary: return "security"
            case .editQueued(let q): return "edit-\(q.id)"
            case .asyncQuestions(let title, _): return "asyncq-\(title)"
            }
        }
    }

    let store: WorkspaceStore
    let key: RuntimeTaskKey
    let projectName: String
    let isGeneral: Bool

    @State private var detailResponse: TaskDetailResponse? = nil
    @State private var isLoading = false
    @State private var errorText: String? = nil

    // Composer & input state
    @State private var draftText = ""
    @State private var quotedSnippets: [String] = []
    @State private var isConsultMode = false
    @State private var selectedModelOverride: ModelTarget? = nil
    @State private var isSending = false
    @State private var showStopConfirm = false
    @State private var showRenameAlert = false
    @State private var renameDraft = ""

    @State private var showPhotoPicker = false
    @State private var showFileImporter = false
    @State private var showModelPicker = false
    @State private var pickedPhotos: [PhotosPickerItem] = []
    @State private var pendingAttachments: [ComposerAttachment] = []
    @State private var dictation = SpeechDictationController()

    // Live autocomplete state (`/` commands & `@` workspace files)
    @State private var cachedWorkspaceFiles: [String] = []
    @State private var fileSuggestions: [String] = []
    @State private var isLoadingFiles = false
    @State private var fileLookupTask: Task<Void, Never>? = nil

    // Reading & UI state
    @State private var activeSheet: ActiveSheet? = nil
    @State private var expandedWorkLogs: Set<String> = []
    @State private var showLiveThinking = false
    @State private var showQueuedList = false
    @State private var isPinnedToBottom = true
    @State private var editingQueuedText = ""

    // Async question sheet bindings
    @State private var asyncStringValues: [String: String] = [:]
    @State private var asyncMultiValues: [String: Set<String>] = [:]
    @State private var asyncBoolValues: [String: Bool] = [:]
    @State private var asyncCustomValues: [String: String] = [:]

    private var isOnline: Bool { store.sessions.isOnline(key.runtimeId) }
    private var detail: TaskDetail? { detailResponse?.detail }
    private var taskState: TaskState? { detail?.state }
    private var activeRun: LiveRunSnapshot? { detailResponse?.activeRun }
    private var isRunning: Bool { detail?.isRunning == true || activeRun != nil }
    private var liveElicitation: PendingElicitationItem? { store.pendingElicitation(for: key) }
    private var revisionSignal: Int { store.taskDetailRevisionByKey[key] ?? 0 }

    private var availableHarnesses: [HarnessInfo] {
        (store.snapshotsByRuntime[key.runtimeId]?.harnesses ?? []).filter { $0.available != false }
    }

    private var liveStreamText: String {
        store.streams.text(for: activeRun?.id)
    }

    private var liveThinkingText: String {
        store.streams.thinking(for: activeRun?.id)
    }

    private var liveTraces: [LiveTraceEntry] {
        store.streams.traces(for: activeRun?.id)
    }

    private var workbenchDotColor: Color? {
        if taskState?.latestChecks?.allPassed == false { return PlumColors.danger.raw }
        if taskState?.latestReview?.verdict == "block" || taskState?.latestReview?.verdict == "concern" {
            return PlumColors.warning.raw
        }
        if detail?.derivedStatus == .readyToDeliver { return PlumColors.success.raw }
        return nil
    }

    private var smartWorkbenchInitialTab: WorkbenchTab {
        if taskState?.latestChecks?.allPassed == false { return .checks }
        if taskState?.latestReview?.verdict == "block" || taskState?.latestReview?.verdict == "concern" {
            return .review
        }
        if !isGeneral && (detail?.diffStats.filesChanged ?? 0) > 0 { return .diff }
        if detail?.planMarkdown?.isEmpty == false { return .plan }
        return isGeneral ? .runs : .diff
    }

    private var activeSlashFilter: String? {
        ComposerTriggerParser.slashFilter(in: draftText)
    }

    private var activeAtMentionQuery: String? {
        ComposerTriggerParser.atMentionQuery(in: draftText)
    }

    private var displayedFileSuggestions: [String] {
        guard let q = activeAtMentionQuery else { return [] }
        if !fileSuggestions.isEmpty { return fileSuggestions }
        if q.isEmpty { return cachedWorkspaceFiles }
        return cachedWorkspaceFiles.filter { $0.localizedCaseInsensitiveContains(q) }
    }

    var body: some View {
        VStack(spacing: 0) {
            // Strict MAX-1 Conditional Bar (0 height in normal steady state!)
            conditionalTopStrip

            conversationStream

            if let elic = liveElicitation {
                ComposerMorphingDeck(store: store, key: key, item: elic) {
                    Task { await loadDetail() }
                }
                .transition(.move(edge: .bottom).combined(with: .opacity))
            } else {
                bottomComposerArea
            }
        }
        .background(PlumColors.surfacePaper.ignoresSafeArea())
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                Button {
                    renameDraft = taskState?.title ?? ""
                    showRenameAlert = true
                } label: {
                    VStack(spacing: 1) {
                        Text(taskState?.title ?? "任务对话")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(PlumColors.textPrimary)
                            .lineLimit(1)
                        Text(headerSubtitle)
                            .font(.caption2)
                            .foregroundStyle(PlumColors.textTertiary)
                            .lineLimit(1)
                    }
                }
                .buttonStyle(.plain)
            }

            ToolbarItemGroup(placement: .topBarTrailing) {
                Button {
                    PlumHaptics.selection()
                    activeSheet = .workbench(initialTab: smartWorkbenchInitialTab)
                } label: {
                    ZStack(alignment: .topTrailing) {
                        Image(systemName: "rectangle.split.2x1")
                            .font(.body.weight(.medium))
                        if let dot = workbenchDotColor {
                            Circle()
                                .fill(dot)
                                .frame(width: 7, height: 7)
                                .offset(x: 3, y: -2)
                        }
                    }
                }
                .accessibilityLabel("打开工程检查器")

                Menu {
                    if !isGeneral {
                        Button {
                            activeSheet = .delivery
                        } label: {
                            Label("交付代码（PR / 合入）", systemImage: "paperplane")
                        }
                    } else {
                        Button {
                            activeSheet = .promote
                        } label: {
                            Label("转入代码项目", systemImage: "folder.badge.plus")
                        }
                    }

                    Button {
                        activeSheet = .handoff
                    } label: {
                        Label("交接新任务", systemImage: "arrow.triangle.branch")
                    }

                    Button {
                        renameDraft = taskState?.title ?? ""
                        showRenameAlert = true
                    } label: {
                        Label("重命名任务", systemImage: "pencil")
                    }

                    Divider()

                    if let state = taskState {
                        if state.status == "open" {
                            Button(role: .destructive) {
                                Task {
                                    try? await store.closeTask(key: key)
                                    await loadDetail()
                                }
                            } label: {
                                Label("结束任务", systemImage: "archivebox")
                            }
                        } else {
                            Button {
                                Task {
                                    try? await store.reopenTask(key: key)
                                    await loadDetail()
                                }
                            } label: {
                                Label("重新打开任务", systemImage: "arrow.uturn.backward")
                            }
                        }
                    }

                    Button {
                        activeSheet = .securityBoundary
                    } label: {
                        Label("安全权限边界", systemImage: "shield.lefthalf.filled")
                    }
                } label: {
                    Image(systemName: "ellipsis.circle")
                        .font(.body.weight(.medium))
                }
            }
        }
        .animation(.snappy(duration: 0.28), value: liveElicitation?.elicitationId)
        .task(id: revisionSignal) {
            await loadDetail()
        }
        .onAppear {
            if draftText.isEmpty {
                draftText = store.draftText(for: key)
            }
        }
        .onDisappear {
            dictation.stop()
        }
        .onChange(of: draftText) { _, next in
            store.saveDraft(runtimeId: key.runtimeId, projectId: key.projectId, taskId: key.taskId, text: next)
            scheduleFileAutocompleteIfNeeded()
        }
        .onChange(of: pickedPhotos) { _, items in
            guard !items.isEmpty else { return }
            Task { await loadPickedPhotos(items) }
        }
        .photosPicker(isPresented: $showPhotoPicker, selection: $pickedPhotos, maxSelectionCount: 6, matching: .images)
        .fileImporter(isPresented: $showFileImporter, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
            handleImportedFiles(result)
        }
        .sheet(isPresented: $showModelPicker) {
            ModelEffortPickerSheet(
                harnesses: availableHarnesses,
                selection: $selectedModelOverride
            )
            .presentationDetents([.large])
            .presentationDragIndicator(.visible)
            .presentationCornerRadius(28)
        }
        .alert("停止当前运行？", isPresented: $showStopConfirm) {
            Button("取消", role: .cancel) {}
            Button("停止", role: .destructive) {
                Task { await stopCurrentRun() }
            }
        } message: {
            Text("将结束当前 Agent 轮次，已修改的代码保留在工作区。")
        }
        .alert("重命名任务", isPresented: $showRenameAlert) {
            TextField("输入新标题", text: $renameDraft)
            Button("取消", role: .cancel) {}
            Button("保存") {
                let trimmed = renameDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !trimmed.isEmpty else { return }
                Task {
                    try? await store.renameTask(key: key, title: trimmed)
                    await loadDetail()
                }
            }
        }
        .sheet(item: $activeSheet) { sheet in
            sheetView(sheet)
        }
    }

    private var headerSubtitle: String {
        if let branch = taskState?.worktree.branch, !branch.isEmpty {
            return "\(projectName) · \(branch)"
        }
        return projectName
    }

    // MARK: - Strict MAX-1 Conditional Top Strip

    @ViewBuilder
    private var conditionalTopStrip: some View {
        if !isOnline {
            HStack(spacing: 8) {
                Image(systemName: "wifi.slash").font(.caption)
                Text("当前离线 · 可阅读缓存并撰写草稿，联网后手动发送")
                    .font(.caption)
                Spacer()
            }
            .foregroundStyle(PlumColors.warning.text)
            .padding(.horizontal, PlumSpacing.lg)
            .padding(.vertical, 8)
            .background(PlumColors.warning.soft, ignoresSafeAreaEdges: [])
        } else if !isGeneral, !isRunning, detail?.derivedStatus == .readyToDeliver, let stats = detail?.diffStats, stats.filesChanged > 0 {
            Button {
                PlumHaptics.soft()
                activeSheet = .delivery
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "checkmark.circle.fill")
                        .font(.caption)
                        .foregroundStyle(PlumColors.success.raw)
                    Text("已就绪可交付 · +\(stats.additions) -\(stats.deletions)（\(stats.filesChanged) 文件）")
                        .font(.caption.weight(.medium))
                        .monospacedDigit()
                        .foregroundStyle(PlumColors.success.text)
                    Spacer()
                    Text("去交付")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(PlumColors.success.text)
                    Image(systemName: "chevron.right")
                        .font(.caption2.weight(.bold))
                        .foregroundStyle(PlumColors.success.text)
                }
                .padding(.horizontal, PlumSpacing.lg)
                .padding(.vertical, 8)
                .background(PlumColors.success.soft, ignoresSafeAreaEdges: [])
            }
            .buttonStyle(.plain)
        }
    }

    // MARK: - Full-Bleed Editorial Paper Conversation Stream

    private var conversationStream: some View {
        ScrollViewReader { proxy in
            ZStack(alignment: .bottomTrailing) {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 26) {
                        if isLoading && taskState == nil {
                            HStack(spacing: 10) {
                                AgentLogoPulseMark(size: 22, isAnimating: true)
                                PlumShimmerLabel("正在同步会话…")
                                    .font(.subheadline.weight(.medium))
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.top, 24)
                        } else if let errorText, taskState == nil {
                            PlumEmptyView(
                                icon: "exclamationmark.triangle",
                                title: "暂时无法读取任务",
                                subtitle: errorText,
                                actionTitle: "重试"
                            ) {
                                Task { await loadDetail() }
                            }
                        } else if let state = taskState {
                            ForEach(state.messages) { msg in
                                messageView(msg)
                            }

                            if let activeRun {
                                liveStreamingSection(activeRun)
                            } else if isSending {
                                HStack(spacing: 10) {
                                    AgentLogoPulseMark(size: 22, isAnimating: true)
                                    PlumShimmerLabel("正在思考…")
                                        .font(.subheadline.weight(.medium))
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(.vertical, 4)
                                .transition(.opacity)
                            }

                            if !isRunning && !isGeneral, let stats = detail?.diffStats, stats.filesChanged > 0 {
                                diffSummaryArtifactCard(stats: stats, checks: state.latestChecks)
                            }

                            Color.clear
                                .frame(height: 1)
                                .id("chat-bottom-anchor")
                                .onAppear { isPinnedToBottom = true }
                                .onDisappear { isPinnedToBottom = false }
                        }
                    }
                    .padding(.horizontal, 18)
                    .padding(.vertical, 18)
                }
                .scrollDismissesKeyboard(.interactively)
                .onChange(of: liveStreamText.count) { _, _ in
                    scrollToBottomIfPinned(proxy: proxy, duration: 0.14)
                }
                .onChange(of: taskState?.messages.count ?? 0) { _, _ in
                    scrollToBottomIfPinned(proxy: proxy, duration: 0.2)
                }

                if !isPinnedToBottom {
                    Button {
                        PlumHaptics.light()
                        isPinnedToBottom = true
                        withAnimation(.snappy(duration: 0.22)) {
                            proxy.scrollTo("chat-bottom-anchor", anchor: .bottom)
                        }
                    } label: {
                        Image(systemName: "arrow.down")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(PlumColors.textPrimary)
                            .frame(width: 38, height: 38)
                    }
                    .buttonStyle(.plain)
                    .glassEffect(.regular.interactive(), in: .circle)
                    .padding(14)
                    .accessibilityLabel("回到底部")
                }
            }
        }
    }

    private func scrollToBottomIfPinned(proxy: ScrollViewProxy, duration: Double) {
        guard isPinnedToBottom else { return }
        withAnimation(.easeOut(duration: duration)) {
            proxy.scrollTo("chat-bottom-anchor", anchor: .bottom)
        }
    }

    // MARK: - Message Rendering (Editorial AI Stream — ChatGPT / Claude / Antigravity)

    @ViewBuilder
    private func messageView(_ msg: TaskMessage) -> some View {
        if msg.role == "user" {
            HStack {
                Spacer(minLength: 44)
                VStack(alignment: .trailing, spacing: 6) {
                    if let cmd = msg.slashCommand, !cmd.isEmpty {
                        PlumBadge("/\(cmd)", tone: .brand)
                    }
                    Text(msg.text)
                        .font(.body)
                        .foregroundStyle(PlumColors.textPrimary)
                        .lineSpacing(3.5)
                        .textSelection(.enabled)
                        .padding(.horizontal, 15)
                        .padding(.vertical, 10)
                        .background(PlumColors.surfaceSunken, in: RoundedRectangle(cornerRadius: 20, style: .continuous))

                    if let atts = msg.attachments, !atts.isEmpty {
                        HStack(spacing: 6) {
                            ForEach(atts) { att in
                                Label(att.name, systemImage: att.isImage == true ? "photo" : "doc")
                                    .font(.caption2)
                                    .foregroundStyle(PlumColors.textSecondary)
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 4)
                                    .background(PlumColors.surfaceSunken, in: Capsule())
                            }
                        }
                    }
                }
            }
        } else if msg.role == "system" {
            VStack(alignment: .leading, spacing: 6) {
                Text(msg.text)
                    .font(.caption)
                    .foregroundStyle(PlumColors.textSecondary)
                    .textSelection(.enabled)
                if let snap = msg.checksSnapshot {
                    artifactPortalCard(
                        icon: snap.allPassed ? "checkmark.circle.fill" : "xmark.circle.fill",
                        tone: snap.allPassed ? .success : .danger,
                        title: snap.allPassed ? "项目检查全部通过" : "项目检查存在失败项",
                        subtitle: "\(snap.results.count) 项检查 · 点击查看日志"
                    ) {
                        activeSheet = .workbench(initialTab: .checks)
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        } else {
            // Assistant: clean full-bleed editorial prose (no IM avatar/header bar!)
            VStack(alignment: .leading, spacing: 12) {
                if let blocks = msg.blocks, !blocks.isEmpty {
                    ForEach(Array(blocks.enumerated()), id: \.offset) { idx, block in
                        blockView(block, id: "\(msg.id)-\(idx)")
                    }
                } else {
                    if let summary = msg.stepsSummary {
                        collapsibleStepsRow(summary: summary, durationMs: summary.thinkingMs, id: "\(msg.id)-steps")
                    }
                    if !msg.text.isEmpty {
                        PlumMarkdownView(msg.text)
                    }
                }

                if let consult = msg.consultation {
                    consultationArtifactCard(consult)
                }

                if let report = msg.reviewReport {
                    artifactPortalCard(
                        icon: "sparkles",
                        tone: report.verdict == "pass" ? .success : .warning,
                        title: "异构审查 · \(report.reviewerModel)",
                        subtitle: report.summary
                    ) {
                        activeSheet = .workbench(initialTab: .review)
                    }
                }

                if let questions = msg.questions, !questions.isEmpty {
                    PlumSecondaryButton("填写结构化回答（\(questions.count) 项）", systemImage: "list.bullet.clipboard", tone: .brand) {
                        asyncStringValues = [:]
                        asyncMultiValues = [:]
                        asyncBoolValues = [:]
                        asyncCustomValues = [:]
                        for f in questions {
                            if f.kind == "single_select", let rec = f.options?.first(where: { $0.recommended == true }) {
                                asyncStringValues[f.key] = rec.value
                            }
                        }
                        activeSheet = .asyncQuestions(title: "请确认以下方案问题", fields: questions)
                    }
                }

                assistantFooterBar(msg)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    /// Quiet ChatGPT / Claude / Antigravity-style action footer beneath each completed assistant reply.
    @ViewBuilder
    private func assistantFooterBar(_ msg: TaskMessage) -> some View {
        let copyableText: String = {
            if !msg.text.isEmpty { return msg.text }
            let joined = (msg.blocks ?? []).compactMap(\.text).joined(separator: "\n\n")
            return joined
        }()
        let modelName = resolvedDisplayModelName(harnessId: msg.harness, modelId: msg.effectiveModel ?? msg.model)

        if !copyableText.isEmpty || modelName != nil {
            HStack(spacing: 10) {
                if !copyableText.isEmpty {
                    PlumQuietCopyButton(text: copyableText)
                        .padding(.leading, -6)
                }

                if let modelName {
                    let vendor = ModelVendor.resolve(
                        harnessId: msg.harness,
                        modelId: msg.effectiveModel ?? msg.model ?? modelName,
                        provider: nil
                    )
                    HStack(spacing: 5) {
                        ModelVendorIconView(vendor: vendor, size: 12.5)
                            .opacity(0.78)
                        Text(modelName)
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(PlumColors.textTertiary)
                            .lineLimit(1)
                    }
                }

                Spacer()
            }
            .padding(.top, 2)
        }
    }

    private func resolvedDisplayModelName(harnessId: String?, modelId: String?) -> String? {
        guard let modelId, !modelId.isEmpty else { return nil }
        for h in availableHarnesses {
            if let hid = harnessId, h.id != hid { continue }
            if let matched = h.models?.first(where: { $0.model == modelId }), let label = matched.label, !label.isEmpty {
                return label
            }
        }
        return modelId
    }

    private func collapsibleStepsRow(summary: TaskMessageStepSummary, durationMs: Double?, id: String) -> some View {
        let expanded = expandedWorkLogs.contains(id)
        let summaryText = formattedStepSummary(summary: summary, durationMs: durationMs)

        return VStack(alignment: .leading, spacing: 8) {
            Button {
                PlumHaptics.light()
                withAnimation(.snappy(duration: 0.2)) {
                    if expanded { expandedWorkLogs.remove(id) } else { expandedWorkLogs.insert(id) }
                }
            } label: {
                HStack(spacing: 5) {
                    Text(summaryText)
                        .font(.footnote.weight(.medium))
                        .foregroundStyle(PlumColors.textSecondary)
                        .lineLimit(1)
                    if summary.commandsFailed > 0 {
                        Text("· \(summary.commandsFailed) 项失败")
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(PlumColors.danger.text)
                    }
                    Image(systemName: expanded ? "chevron.down" : "chevron.right")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(PlumColors.textTertiary)
                    Spacer(minLength: 0)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if expanded {
                VStack(alignment: .leading, spacing: 6) {
                    if summary.readFiles > 0 {
                        Label("查阅 \(summary.readFiles) 个文件", systemImage: "doc.text")
                            .font(.caption)
                            .foregroundStyle(PlumColors.textSecondary)
                    }
                    if !summary.editedFiles.isEmpty {
                        VStack(alignment: .leading, spacing: 4) {
                            Label("修改 \(summary.editedFiles.count) 个文件", systemImage: "pencil")
                                .font(.caption)
                                .foregroundStyle(PlumColors.textSecondary)
                            ForEach(summary.editedFiles, id: \.self) { path in
                                Text(path)
                                    .font(.caption2.monospaced())
                                    .foregroundStyle(PlumColors.textTertiary)
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                                    .padding(.leading, 18)
                            }
                        }
                    }
                    if summary.commandsRun > 0 {
                        Label("执行 \(summary.commandsRun) 条命令", systemImage: "terminal")
                            .font(.caption)
                            .foregroundStyle(PlumColors.textSecondary)
                    }
                }
                .padding(.leading, 12)
                .overlay(alignment: .leading) {
                    Rectangle()
                        .fill(PlumColors.hairline)
                        .frame(width: 1.5)
                        .padding(.vertical, 2)
                }
                .padding(.leading, 3)
            }
        }
    }

    private func formattedStepSummary(summary: TaskMessageStepSummary, durationMs: Double?) -> String {
        var parts: [String] = []
        if let ms = durationMs ?? summary.thinkingMs, ms >= 500 {
            parts.append("已思考 \(PlumRelativeTime.duration(ms: ms))")
        }
        var actions: [String] = []
        if summary.readFiles > 0 { actions.append("查阅 \(summary.readFiles) 个文件") }
        let editedCount = summary.editedFilesCount ?? summary.editedFiles.count
        if editedCount > 0 { actions.append("修改 \(editedCount) 个文件") }
        if summary.commandsRun > 0 { actions.append("执行 \(summary.commandsRun) 条命令") }
        if !actions.isEmpty {
            parts.append(actions.joined(separator: "、"))
        }
        return parts.isEmpty ? "已完成思考与执行" : parts.joined(separator: " · ")
    }

    @ViewBuilder
    private func blockView(_ block: TaskMessageBlock, id: String) -> some View {
        switch block.kind {
        case "steps":
            if let summary = block.summary {
                collapsibleStepsRow(summary: summary, durationMs: block.durationMs ?? summary.thinkingMs, id: id)
            }

        case "qa":
            HStack(spacing: 8) {
                Image(systemName: "checkmark.circle")
                    .font(.caption)
                    .foregroundStyle(PlumColors.brand)
                Text(block.answerSummary ?? block.title ?? "已确认")
                    .font(.caption)
                    .foregroundStyle(PlumColors.textSecondary)
                    .lineLimit(2)
            }
            .padding(.leading, 12)
            .overlay(alignment: .leading) {
                Rectangle()
                    .fill(PlumColors.brand.opacity(0.45))
                    .frame(width: 1.5)
            }

        default:
            if let text = block.text, !text.isEmpty {
                PlumMarkdownView(text)
            }
        }
    }

    // MARK: - First-Class Artifact Cards

    private func artifactPortalCard(
        icon: String,
        tone: PlumTone,
        title: String,
        subtitle: String,
        action: @escaping () -> Void
    ) -> some View {
        Button {
            PlumHaptics.selection()
            action()
        } label: {
            HStack(spacing: 12) {
                Image(systemName: icon)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(tone.raw)
                    .frame(width: 22)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(PlumColors.textPrimary)
                        .lineLimit(1)
                    Text(subtitle)
                        .font(.caption)
                        .foregroundStyle(PlumColors.textSecondary)
                        .lineLimit(1)
                }
                Spacer()
                Image(systemName: "chevron.right")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(PlumColors.textTertiary)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 12)
            .background(PlumColors.surfaceSunken, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .strokeBorder(PlumColors.hairline, lineWidth: 0.75)
            )
        }
        .buttonStyle(.plain)
    }

    private func diffSummaryArtifactCard(stats: MobileDiffStats, checks: TaskChecksSnapshot?) -> some View {
        let checkPart: String = {
            guard let checks else { return "点击审阅 Diff 或触发检查" }
            return checks.allPassed ? "检查全部通过" : "存在失败检查"
        }()
        return artifactPortalCard(
            icon: "doc.text.magnifyingglass",
            tone: checks?.allPassed == false ? .danger : .success,
            title: "代码改动 · \(stats.filesChanged) 个文件（+\(stats.additions) -\(stats.deletions)）",
            subtitle: checkPart
        ) {
            activeSheet = .workbench(initialTab: .diff)
        }
    }

    private func consultationArtifactCard(_ report: TaskConsultationReport) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Image(systemName: "stethoscope")
                    .font(.subheadline)
                    .foregroundStyle(PlumColors.info.raw)
                Text("专家会诊 · \(report.oracleModel)")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(PlumColors.textPrimary)
                Spacer()
            }

            PlumMarkdownView(report.summary.isEmpty ? report.markdown : report.summary, compact: true)

            if let recs = report.recommendations, !recs.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(recs) { rec in
                        Text("• \(rec.title)")
                            .font(.caption)
                            .foregroundStyle(PlumColors.textSecondary)
                    }
                }
            }

            PlumSecondaryButton("采纳会诊结论并填入输入框", systemImage: "arrow.turn.down.left", tone: .info) {
                let snippet = "请采纳专家会诊建议并实施：\n\(report.summary)"
                draftText = draftText.isEmpty ? snippet : "\(draftText)\n\n\(snippet)"
            }
        }
        .padding(14)
        .background(PlumColors.info.soft, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
    }

    // MARK: - Modern 3-Phase Live Streaming & Thinking Section

    private func liveStreamingSection(_ run: LiveRunSnapshot) -> some View {
        let phase = store.streams.livePipelineByKey[key] ?? detailResponse?.pipelinePhase
        let hasProse = !liveStreamText.isEmpty
        let hasProcessDetail = !liveThinkingText.isEmpty || !liveTraces.isEmpty
        let semanticStatus: String = {
            if hasProse {
                return liveTraces.isEmpty ? "已思考" : "已思考 · 执行了 \(liveTraces.count) 项操作"
            }
            if let p = phase?.phase?.lowercased(), !p.isEmpty {
                switch p {
                case "checks", "check":
                    if let name = phase?.checkName, !name.isEmpty { return "正在运行检查 · \(name)…" }
                    return "正在运行项目检查…"
                case "review":
                    return "正在进行异构代码审查…"
                case "plan":
                    return "正在调研并起草方案…"
                default:
                    break
                }
            }
            if let last = liveTraces.last, !last.summary.isEmpty {
                return last.summary
            }
            return liveThinkingText.isEmpty ? "正在思考…" : "正在深度思考…"
        }()

        return VStack(alignment: .leading, spacing: 12) {
            // Phase A/B Header: Breathing official Mangosteen product logo + sweeping shimmer status
            Button {
                guard hasProcessDetail else { return }
                PlumHaptics.light()
                withAnimation(.snappy(duration: 0.2)) {
                    showLiveThinking.toggle()
                }
            } label: {
                HStack(spacing: 9) {
                    AgentLogoPulseMark(size: hasProse ? 17 : 21, isAnimating: !hasProse)

                    if hasProse {
                        Text(semanticStatus)
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(PlumColors.textSecondary)
                            .lineLimit(1)
                    } else {
                        PlumShimmerLabel(semanticStatus)
                            .font(.subheadline.weight(.medium))
                            .lineLimit(1)
                    }

                    if hasProcessDetail {
                        Image(systemName: showLiveThinking ? "chevron.down" : "chevron.right")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(PlumColors.textTertiary)
                    }

                    Spacer(minLength: 0)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            // Sleek 1.5pt Vertical Rail Timeline (expanded thinking OR active tool traces before prose)
            if hasProcessDetail && (showLiveThinking || (!hasProse && !liveTraces.isEmpty)) {
                VStack(alignment: .leading, spacing: 8) {
                    if showLiveThinking && !liveThinkingText.isEmpty {
                        Text(liveThinkingText)
                            .font(.caption)
                            .foregroundStyle(PlumColors.textSecondary)
                            .lineSpacing(3.5)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }

                    let visibleTraces = showLiveThinking ? Array(liveTraces.suffix(8)) : Array(liveTraces.suffix(2))
                    if !visibleTraces.isEmpty {
                        VStack(alignment: .leading, spacing: 6) {
                            ForEach(visibleTraces) { trace in
                                HStack(spacing: 7) {
                                    Circle()
                                        .fill(trace.isError ? PlumColors.danger.raw : PlumColors.textTertiary)
                                        .frame(width: 4.5, height: 4.5)
                                    Text(trace.summary)
                                        .font(.caption.monospaced())
                                        .foregroundStyle(trace.isError ? PlumColors.danger.text : PlumColors.textSecondary)
                                        .lineLimit(1)
                                        .truncationMode(.middle)
                                }
                            }
                        }
                    }
                }
                .padding(.leading, 12)
                .overlay(alignment: .leading) {
                    Rectangle()
                        .fill(PlumColors.hairline)
                        .frame(width: 1.5)
                        .padding(.vertical, 2)
                }
                .padding(.leading, 9)
                .transition(.opacity)
            }

            // Phase B: Full-bleed streaming Markdown prose + breathing trailing cursor
            if hasProse {
                VStack(alignment: .leading, spacing: 8) {
                    PlumMarkdownView(liveStreamText)
                    StreamingPulseCursor()
                        .padding(.top, 2)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    // MARK: - Floating Liquid Glass Composer + Slash / @ Popovers

    private var bottomComposerArea: some View {
        VStack(spacing: 6) {
            if let slashFilter = activeSlashFilter {
                ComposerSlashPopover(commands: ComposerSlashCommand.chatCommands, filter: slashFilter) { item in
                    applySlashCommand(item)
                }
            } else if activeAtMentionQuery != nil {
                ComposerFileMentionPopover(
                    files: displayedFileSuggestions,
                    isLoading: isLoadingFiles,
                    emptyMessage: isGeneral ? "通用对话暂不支持引用代码文件" : "未找到匹配的工作区文件"
                ) { path in
                    insertAtMention(path)
                }
            }

            if let queued = taskState?.queuedTurns, !queued.isEmpty {
                queuedTurnsCompactBar(queued)
            }

            floatingComposerCapsule
        }
        .padding(.horizontal, 12)
        .padding(.bottom, 8)
        .padding(.top, 4)
        .background(PlumColors.surfacePaper)
    }

    private func queuedTurnsCompactBar(_ queued: [QueuedTurn]) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Button {
                PlumHaptics.light()
                withAnimation(.snappy(duration: 0.2)) {
                    showQueuedList.toggle()
                }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: showQueuedList ? "chevron.down" : "chevron.right")
                        .font(.system(size: 10, weight: .semibold))
                    Text("排队等待执行（\(queued.count)）")
                        .font(.caption.weight(.medium))
                    Spacer()
                    if !isRunning {
                        Button("立即执行") {
                            Task {
                                try? await store.drainQueue(key: key)
                                await loadDetail()
                            }
                        }
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(PlumColors.brand)
                    }
                }
                .foregroundStyle(PlumColors.textSecondary)
                .padding(.horizontal, 12)
                .padding(.vertical, 7)
                .background(PlumColors.surfaceSunken, in: Capsule())
            }
            .buttonStyle(.plain)

            if showQueuedList {
                VStack(spacing: 6) {
                    ForEach(queued) { item in
                        HStack(spacing: 8) {
                            Text(item.text)
                                .font(.caption)
                                .foregroundStyle(PlumColors.textPrimary)
                                .lineLimit(1)
                            Spacer()
                            Button("插话") {
                                Task {
                                    try? await store.steerQueuedTurn(key: key, queuedId: item.id)
                                    await loadDetail()
                                }
                            }
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(PlumColors.brand)

                            Button("改") {
                                editingQueuedText = item.text
                                activeSheet = .editQueued(item)
                            }
                            .font(.caption2)
                            .foregroundStyle(PlumColors.textSecondary)

                            Button {
                                Task {
                                    try? await store.deleteQueuedTurn(key: key, queuedId: item.id)
                                    await loadDetail()
                                }
                            } label: {
                                Image(systemName: "xmark")
                                    .font(.caption2)
                                    .foregroundStyle(PlumColors.textTertiary)
                            }
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 7)
                        .background(PlumColors.surfaceSunken, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    }
                }
            }
        }
    }

    private var floatingComposerCapsule: some View {
        let hasText = !draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let hasContent = hasText || !quotedSnippets.isEmpty || !pendingAttachments.isEmpty

        return VStack(alignment: .leading, spacing: 10) {
            if !quotedSnippets.isEmpty || isConsultMode || !pendingAttachments.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    if isConsultMode || !quotedSnippets.isEmpty {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 6) {
                                if isConsultMode {
                                    HStack(spacing: 4) {
                                        Image(systemName: "stethoscope").font(.caption2)
                                        Text("专家会诊").font(.caption2.weight(.semibold))
                                        Button {
                                            isConsultMode = false
                                        } label: {
                                            Image(systemName: "xmark").font(.system(size: 9, weight: .bold))
                                        }
                                    }
                                    .foregroundStyle(PlumColors.info.text)
                                    .padding(.horizontal, 9)
                                    .padding(.vertical, 5)
                                    .background(PlumColors.info.soft, in: Capsule())
                                }

                                ForEach(quotedSnippets, id: \.self) { snippet in
                                    HStack(spacing: 4) {
                                        Image(systemName: "quote.opening").font(.system(size: 9))
                                        Text(snippet).font(.caption2.monospaced()).lineLimit(1)
                                        Button {
                                            quotedSnippets.removeAll { $0 == snippet }
                                        } label: {
                                            Image(systemName: "xmark").font(.system(size: 9, weight: .bold))
                                        }
                                    }
                                    .foregroundStyle(PlumColors.brand)
                                    .padding(.horizontal, 9)
                                    .padding(.vertical, 5)
                                    .background(PlumColors.brandSoft, in: Capsule())
                                }
                            }
                        }
                    }

                    if !pendingAttachments.isEmpty {
                        ComposerAttachmentsStrip(attachments: pendingAttachments) { id in
                            pendingAttachments.removeAll { $0.id == id }
                        }
                    }
                }
            }

            TextField(
                isConsultMode
                    ? "向异构专家模型提问（只读，不修改代码）…"
                    : (isOnline ? "发消息，输入 /plan 或 @文件…" : "离线草稿（联网后需手动发送）"),
                text: $draftText,
                axis: .vertical
            )
            .font(.body)
            .foregroundStyle(PlumColors.textPrimary)
            .lineSpacing(3)
            .lineLimit(1...6)
            .padding(.horizontal, 2)

            HStack(spacing: 8) {
                ComposerAttachmentMenuButton(
                    onPickPhotos: { showPhotoPicker = true },
                    onPickFiles: { showFileImporter = true }
                )

                if !availableHarnesses.isEmpty {
                    AntigravityModelPill(
                        harnesses: availableHarnesses,
                        selection: selectedModelOverride
                    ) {
                        showModelPicker = true
                    }
                }

                Spacer(minLength: 4)

                if !isOnline {
                    Button {
                        store.saveDraft(runtimeId: key.runtimeId, projectId: key.projectId, taskId: key.taskId, text: draftText)
                        PlumHaptics.success()
                    } label: {
                        Image(systemName: "tray.and.arrow.down.fill")
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(PlumColors.primaryForeground)
                            .frame(width: 34, height: 34)
                            .background(PlumColors.primary, in: Circle())
                    }
                    .buttonStyle(.plain)
                    .disabled(!hasContent)
                } else {
                    if !isRunning || hasContent {
                        Button {
                            dictation.toggle(currentText: draftText) { updated in
                                draftText = updated
                            }
                        } label: {
                            Image(systemName: dictation.isRecording ? "stop.fill" : "mic")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(dictation.isRecording ? PlumColors.danger.text : PlumColors.textSecondary)
                                .frame(width: 32, height: 32)
                                .background(
                                    dictation.isRecording ? PlumColors.danger.soft : Color.clear,
                                    in: Circle()
                                )
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(dictation.isRecording ? "停止语音输入" : "语音输入")
                    }

                    if isRunning && !hasContent {
                        Button {
                            PlumHaptics.warning()
                            showStopConfirm = true
                        } label: {
                            Image(systemName: "stop.fill")
                                .font(.caption.weight(.bold))
                                .foregroundStyle(PlumColors.danger.text)
                                .frame(width: 34, height: 34)
                                .background(PlumColors.danger.soft, in: Circle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("停止当前运行")
                    } else if isRunning && !isConsultMode && hasContent {
                        Menu {
                            Button {
                                Task { await dispatchComposer(modeDispatch: "queue") }
                            } label: {
                                Label("排队发送（本轮结束后执行）", systemImage: "text.badge.plus")
                            }
                            Button {
                                Task { await dispatchComposer(modeDispatch: "steer") }
                            } label: {
                                Label("立即插话引导", systemImage: "bolt.fill")
                            }
                        } label: {
                            Image(systemName: "arrow.up")
                                .font(.subheadline.weight(.bold))
                                .foregroundStyle(PlumColors.primaryForeground)
                                .frame(width: 34, height: 34)
                                .background(PlumColors.primary, in: Circle())
                        } primaryAction: {
                            Task { await dispatchComposer(modeDispatch: "queue") }
                        }
                        .disabled(isSending)
                    } else {
                        Button {
                            Task { await dispatchComposer(modeDispatch: "send") }
                        } label: {
                            Group {
                                if isSending {
                                    ProgressView().tint(PlumColors.primaryForeground).scaleEffect(0.75)
                                } else {
                                    Image(systemName: isConsultMode ? "stethoscope" : "arrow.up")
                                        .font(.subheadline.weight(.bold))
                                }
                            }
                            .foregroundStyle(hasContent ? PlumColors.primaryForeground : PlumColors.textTertiary)
                            .frame(width: 34, height: 34)
                            .background(
                                hasContent ? PlumColors.primary : PlumColors.neutralAccent,
                                in: Circle()
                            )
                        }
                        .buttonStyle(.plain)
                        .disabled(!hasContent || isSending)
                    }
                }
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 11)
        .background(PlumColors.surfaceFloating, in: RoundedRectangle(cornerRadius: 26, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 26, style: .continuous)
                .strokeBorder(PlumColors.hairline, lineWidth: 0.75)
        )
        .shadow(color: .black.opacity(0.10), radius: 12, y: 3)
    }

    // MARK: - Sheet Router

    @ViewBuilder
    private func sheetView(_ sheet: ActiveSheet) -> some View {
        switch sheet {
        case .workbench(let initialTab):
            TaskWorkbenchSheet(
                store: store,
                key: key,
                detail: detail,
                isGeneral: isGeneral,
                initialTab: initialTab,
                onCiteToComposer: { citation in
                    if !quotedSnippets.contains(citation) {
                        quotedSnippets.append(citation)
                    }
                    activeSheet = nil
                },
                onInsertPrompt: { prompt in
                    draftText = draftText.isEmpty ? prompt : "\(draftText)\n\n\(prompt)"
                    activeSheet = nil
                },
                onExecutePlan: {
                    activeSheet = nil
                    Task {
                        _ = try? await store.sendTurn(key: key, text: "请严格按照当前确认的方案开始实施。", mode: "auto", dispatch: "send")
                        await loadDetail()
                    }
                },
                onOpenDelivery: {
                    activeSheet = .delivery
                },
                onReloadDetail: {
                    Task { await loadDetail() }
                }
            )
            .presentationDetents([.large])
            .presentationCornerRadius(PlumRadius.sheet)

        case .delivery:
            DeliveryConfirmSheet(store: store, key: key, taskDetail: detail) {
                activeSheet = nil
                Task { await loadDetail() }
            }
            .presentationDetents([.large])
            .presentationCornerRadius(PlumRadius.sheet)

        case .handoff:
            HandoffTaskSheet(store: store, key: key) { newTaskId in
                activeSheet = nil
                store.navigationPath.append(AppRoute.taskChat(
                    key: RuntimeTaskKey(runtimeId: key.runtimeId, projectId: key.projectId, taskId: newTaskId),
                    projectName: projectName,
                    isGeneral: isGeneral
                ))
            }
            .presentationDetents([.large])
            .presentationCornerRadius(PlumRadius.sheet)

        case .promote:
            PromoteToProjectSheet(store: store, key: key, currentTitle: taskState?.title ?? "通用对话") { newKey, newProjectName in
                activeSheet = nil
                store.navigationPath.append(AppRoute.taskChat(
                    key: newKey,
                    projectName: newProjectName,
                    isGeneral: false
                ))
            }
            .presentationDetents([.medium, .large])
            .presentationCornerRadius(PlumRadius.sheet)

        case .securityBoundary:
            NavigationStack {
                SecurityBoundaryView()
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button("关闭") { activeSheet = nil }
                        }
                    }
            }
            .presentationDetents([.medium, .large])
            .presentationCornerRadius(PlumRadius.sheet)

        case .editQueued(let item):
            NavigationStack {
                Form {
                    TextField("修改排队内容", text: $editingQueuedText, axis: .vertical)
                        .lineLimit(3...8)
                }
                .navigationTitle("编辑排队消息")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("取消") { activeSheet = nil }
                    }
                    ToolbarItem(placement: .confirmationAction) {
                        Button("保存") {
                            let updated = editingQueuedText.trimmingCharacters(in: .whitespacesAndNewlines)
                            guard !updated.isEmpty else { return }
                            Task {
                                try? await store.editQueuedTurn(key: key, queuedId: item.id, text: updated)
                                activeSheet = nil
                                await loadDetail()
                            }
                        }
                    }
                }
            }
            .presentationDetents([.medium])
            .presentationCornerRadius(PlumRadius.sheet)

        case .asyncQuestions(let title, let fields):
            ExpandedQuestionFormSheet(
                title: title,
                fields: fields,
                stringValues: $asyncStringValues,
                multiValues: $asyncMultiValues,
                boolValues: $asyncBoolValues,
                customValues: $asyncCustomValues,
                isSubmitting: isSending,
                onSubmit: {
                    let content = ElicitationHelper.buildContentJSON(
                        fields: fields,
                        stringValues: asyncStringValues,
                        multiValues: asyncMultiValues,
                        boolValues: asyncBoolValues,
                        customValues: asyncCustomValues
                    )
                    var lines: [String] = []
                    for field in fields {
                        if let val = content[field.key] {
                            lines.append("- **\(field.header ?? field.title)**: \(val)")
                        }
                        if let ck = field.customFieldKey, let cval = content[ck] {
                            lines.append("- **\(field.header ?? field.title) (补充)**: \(cval)")
                        }
                    }
                    activeSheet = nil
                    draftText = lines.joined(separator: "\n")
                    Task { await dispatchComposer(modeDispatch: "send") }
                }
            )
            .presentationDetents([.large])
            .presentationCornerRadius(PlumRadius.sheet)
        }
    }

    // MARK: - Slash, @ Mentions & Dispatch Actions

    private func applySlashCommand(_ option: ComposerSlashCommand) {
        switch option.id {
        case "plan":
            draftText = "/plan "
        case "ask":
            isConsultMode = true
            draftText = ""
        case "check":
            draftText = ""
            activeSheet = .workbench(initialTab: .checks)
        case "review", "compact":
            draftText = "\(option.command) "
        default:
            draftText = "\(option.command) "
        }
    }

    private func scheduleFileAutocompleteIfNeeded() {
        fileLookupTask?.cancel()
        guard !isGeneral, let query = activeAtMentionQuery, isOnline else {
            fileSuggestions = []
            isLoadingFiles = false
            return
        }
        isLoadingFiles = true
        fileLookupTask = Task {
            try? await Task.sleep(for: .milliseconds(80))
            guard !Task.isCancelled else { return }
            let found = (try? await store.fetchTaskFiles(key: key, query: query)) ?? []
            guard !Task.isCancelled else { return }
            fileSuggestions = found
            if query.isEmpty && !found.isEmpty {
                cachedWorkspaceFiles = found
            }
            isLoadingFiles = false
        }
    }

    private func insertAtMention(_ path: String) {
        draftText = ComposerTriggerParser.replaceAtMention(in: draftText, with: path)
        fileSuggestions = []
    }

    private func loadDetail() async {
        isLoading = true
        errorText = nil
        do {
            let res = try await store.fetchTaskDetail(key: key)
            detailResponse = res
            if !isGeneral && cachedWorkspaceFiles.isEmpty && isOnline {
                Task {
                    if let files = try? await store.fetchTaskFiles(key: key, query: "") {
                        cachedWorkspaceFiles = files
                    }
                }
            }
        } catch {
            errorText = error.localizedDescription
        }
        isLoading = false
    }

    private func loadPickedPhotos(_ items: [PhotosPickerItem]) async {
        let baseIdx = pendingAttachments.count
        for (idx, item) in items.enumerated() {
            if let att = await ComposerAttachment.fromPhotoItem(item, index: baseIdx + idx) {
                pendingAttachments.append(att)
            }
        }
        pickedPhotos = []
    }

    private func handleImportedFiles(_ result: Result<[URL], Error>) {
        switch result {
        case .success(let urls):
            for url in urls {
                do {
                    let att = try ComposerAttachment.fromSecurityScopedURL(url)
                    pendingAttachments.append(att)
                } catch {
                    PlumHaptics.error()
                    store.showBanner(error.localizedDescription, isError: true)
                }
            }
        case .failure(let err):
            PlumHaptics.error()
            store.showBanner("读取文件失败：\(err.localizedDescription)", isError: true)
        }
    }

    private func dispatchComposer(modeDispatch: String) async {
        dictation.stop()
        var parts: [String] = []
        if !quotedSnippets.isEmpty {
            let refs = quotedSnippets.map { "`\($0)`" }.joined(separator: "、")
            parts.append("参考位置：\(refs)")
        }
        let body = draftText.trimmingCharacters(in: .whitespacesAndNewlines)
        if !body.isEmpty { parts.append(body) }
        if parts.isEmpty && !pendingAttachments.isEmpty {
            parts.append("请查看附件内容。")
        }
        let finalText = parts.joined(separator: "\n")
        guard !finalText.isEmpty else { return }

        isSending = true
        PlumHaptics.soft()
        defer { isSending = false }

        do {
            if isConsultMode {
                _ = try await store.consultOracle(key: key, question: finalText, target: selectedModelOverride)
                isConsultMode = false
            } else {
                var stagedIds: [String] = []
                if !pendingAttachments.isEmpty {
                    let uploaded = try await store.uploadAttachments(
                        runtimeId: key.runtimeId,
                        files: pendingAttachments.map { ($0.name, $0.data) }
                    )
                    stagedIds = uploaded.map(\.id)
                }
                _ = try await store.sendTurn(
                    key: key,
                    text: finalText,
                    mode: "auto",
                    dispatch: modeDispatch,
                    stagedAttachmentIds: stagedIds,
                    runnerOverride: selectedModelOverride
                )
            }
            draftText = ""
            quotedSnippets.removeAll()
            pendingAttachments.removeAll()
            pickedPhotos.removeAll()
            store.saveDraft(runtimeId: key.runtimeId, projectId: key.projectId, taskId: key.taskId, text: "")
            await loadDetail()
        } catch {
            PlumHaptics.error()
            store.showBanner(error.localizedDescription, isError: true)
        }
    }

    private func stopCurrentRun() async {
        do {
            try await store.stopRun(key: key, runId: activeRun?.id)
            PlumHaptics.light()
            await loadDetail()
        } catch {
            PlumHaptics.error()
            store.showBanner(error.localizedDescription, isError: true)
        }
    }
}
