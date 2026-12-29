import MangosteenDesignSystem
import MangosteenProtocol
import PhotosUI
import SwiftUI
import UIKit

/// Screen #05: Unified Task Conversation View (core mobile control surface).
struct TaskChatView: View {
    enum ActiveToolSheet: Identifiable {
        case menu
        case plan
        case runs
        case diff
        case checks
        case review
        case delivery
        case handoff
        case promote
        case filesPreview
        case terminalBoundary
        case asyncQuestions(title: String, fields: [ElicitationField])
        case editQueued(QueuedTurn)

        var id: String {
            switch self {
            case .menu: return "menu"
            case .plan: return "plan"
            case .runs: return "runs"
            case .diff: return "diff"
            case .checks: return "checks"
            case .review: return "review"
            case .delivery: return "delivery"
            case .handoff: return "handoff"
            case .promote: return "promote"
            case .filesPreview: return "filesPreview"
            case .terminalBoundary: return "terminalBoundary"
            case .asyncQuestions(let title, _): return "q-\(title)"
            case .editQueued(let q): return "edit-\(q.id)"
            }
        }
    }

    private struct PendingImageItem: Identifiable {
        let id = UUID()
        let name: String
        let data: Data
        let uiImage: UIImage
    }

    let appModel: AppModel
    let key: RuntimeTaskKey
    let projectName: String
    let isGeneral: Bool

    @State private var detailResponse: TaskDetailResponse? = nil
    @State private var isLoading = false
    @State private var errorText: String? = nil

    @State private var draftText: String = ""
    @State private var composerMode: String = "auto"
    @State private var isConsultMode = false
    @State private var isSending = false
    @State private var showStopConfirm = false

    @State private var pickedPhotos: [PhotosPickerItem] = []
    @State private var pendingImages: [PendingImageItem] = []

    @State private var activeSheet: ActiveToolSheet? = nil
    @State private var expandedStepBlocks: Set<String> = []
    @State private var showLiveThinking = false
    @State private var isPinnedToBottom = true
    @State private var editingQueuedText = ""

    private var isOnline: Bool {
        appModel.isRuntimeOnline(key.runtimeId)
    }

    private var detail: TaskDetail? {
        detailResponse?.detail
    }

    private var taskState: TaskState? {
        detail?.state
    }

    private var isRunning: Bool {
        detail?.isRunning == true || detailResponse?.activeRun != nil
    }

    private var activeRunId: String? {
        detailResponse?.activeRun?.id
    }

    private var liveElicitation: PendingElicitationItem? {
        appModel.pendingElicitation(for: key)
    }

    private var runtimeName: String {
        appModel.runtime(for: key.runtimeId)?.displayName ?? key.runtimeId
    }

    private var revisionSignal: Int {
        appModel.taskDetailRevisionByKey[key] ?? 0
    }

    var body: some View {
        VStack(spacing: 0) {
            if let state = taskState {
                contextStrip(state: state)
            }

            if !isOnline {
                offlineNoticeBanner
            }

            ScrollViewReader { proxy in
                ZStack(alignment: .bottomTrailing) {
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 14) {
                            if isLoading && taskState == nil {
                                ProgressView("加载任务对话…")
                                    .frame(maxWidth: .infinity)
                                    .padding(.top, 48)
                            } else if let errorText, taskState == nil {
                                PlumEmptyState(
                                    icon: "exclamationmark.triangle",
                                    title: "暂时无法读取任务",
                                    subtitle: errorText,
                                    actionTitle: "重试"
                                ) {
                                    Task { await loadDetail() }
                                }
                            } else if let state = taskState {
                                if let elic = liveElicitation {
                                    inlineElicitationBanner(elic)
                                }

                                ForEach(state.messages) { msg in
                                    messageView(msg)
                                }

                                if let activeRun = detailResponse?.activeRun {
                                    liveStreamingCard(activeRun)
                                }

                                Color.clear
                                    .frame(height: 1)
                                    .id("chat-bottom-anchor")
                                    .onAppear { isPinnedToBottom = true }
                                    .onDisappear { isPinnedToBottom = false }
                            }
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 12)
                    }
                    .background(PlumColors.canvas)
                    .scrollDismissesKeyboard(.interactively)
                    .onChange(of: activeRunId.flatMap { appModel.liveTextByRun[$0]?.count } ?? 0) { _, _ in
                        if isPinnedToBottom {
                            withAnimation(.easeOut(duration: 0.15)) {
                                proxy.scrollTo("chat-bottom-anchor", anchor: .bottom)
                            }
                        }
                    }
                    .onChange(of: taskState?.messages.count ?? 0) { _, _ in
                        if isPinnedToBottom {
                            withAnimation(.easeOut(duration: 0.2)) {
                                proxy.scrollTo("chat-bottom-anchor", anchor: .bottom)
                            }
                        }
                    }

                    if !isPinnedToBottom {
                        Button {
                            isPinnedToBottom = true
                            withAnimation(.easeOut(duration: 0.2)) {
                                proxy.scrollTo("chat-bottom-anchor", anchor: .bottom)
                            }
                        } label: {
                            Label("回到底部", systemImage: "arrow.down")
                                .font(.caption.weight(.semibold))
                                .padding(.horizontal, 12)
                                .padding(.vertical, 8)
                                .background(PlumColors.paper)
                                .foregroundStyle(PlumColors.brand)
                                .clipShape(Capsule())
                                .shadow(color: .black.opacity(0.12), radius: 6, y: 2)
                        }
                        .padding(14)
                    }
                }
            }

            if let queued = taskState?.queuedTurns, !queued.isEmpty {
                queuedTurnsStrip(queued)
            }

            composerBar
        }
        .navigationTitle(taskState?.title ?? "任务对话")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .tabBar)
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Button {
                    activeSheet = .menu
                } label: {
                    Label("任务工具", systemImage: "square.grid.2x2")
                }
            }
        }
        .task(id: revisionSignal) {
            await loadDetail()
        }
        .onAppear {
            if draftText.isEmpty {
                draftText = appModel.draftText(for: key)
            }
        }
        .onChange(of: draftText) { _, newVal in
            appModel.saveDraft(runtimeId: key.runtimeId, projectId: key.projectId, taskId: key.taskId, text: newVal)
        }
        .onChange(of: pickedPhotos) { _, items in
            Task { await loadPickedImages(items) }
        }
        .alert("停止当前运行？", isPresented: $showStopConfirm) {
            Button("取消", role: .cancel) {}
            Button("停止运行", role: .destructive) {
                Task { await stopCurrentRun() }
            }
        } message: {
            Text("将向电脑端发送中止信号并结束当前 Agent 轮次，已修改的代码会保留在工作区。")
        }
        .sheet(item: $activeSheet) { sheet in
            toolSheetContent(sheet)
        }
    }

    // MARK: - Top Context & Status Strips

    private func contextStrip(state: TaskState) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                PlumStatusTag("\(runtimeName) · \(projectName)", tone: .muted)
                if let branch = state.worktree.branch, !branch.isEmpty {
                    PlumStatusTag(branch, tone: .info)
                }
                if let stats = detail?.diffStats, stats.filesChanged > 0 {
                    Button {
                        activeSheet = .diff
                    } label: {
                        PlumStatusTag("+\(stats.additions) -\(stats.deletions) · \(stats.filesChanged) 文件", tone: .good)
                    }
                    .buttonStyle(.plain)
                }
                if let checks = state.latestChecks {
                    Button {
                        activeSheet = .checks
                    } label: {
                        PlumStatusTag(checks.allPassed ? "检查通过" : "检查失败", tone: checks.allPassed ? .good : .danger)
                    }
                    .buttonStyle(.plain)
                }
                if detail?.planMarkdown?.isEmpty == false {
                    Button {
                        activeSheet = .plan
                    } label: {
                        PlumStatusTag("方案", tone: .brand)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
        }
        .background(PlumColors.paper)
        .overlay(alignment: .bottom) { Divider() }
    }

    private var offlineNoticeBanner: some View {
        HStack(spacing: 8) {
            Image(systemName: "wifi.slash").foregroundStyle(PlumColors.statusWarning)
            Text("当前处于离线模式：可阅读缓存并编辑草稿，联网后需手动点击发送。")
                .font(.caption)
                .foregroundStyle(PlumColors.statusWarning)
            Spacer()
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(PlumColors.statusWarningSoft)
    }

    private func inlineElicitationBanner(_ item: PendingElicitationItem) -> some View {
        let isHighRisk = ElicitationHelper.classifyRisk(item) == .highRisk
        let dest: AppRoute = isHighRisk
            ? .approval(runtimeId: key.runtimeId, item: item)
            : .questionForm(runtimeId: key.runtimeId, item: item)

        return NavigationLink(value: dest) {
            HStack(spacing: 12) {
                PlumGlyph(isHighRisk ? "exclamationmark.shield.fill" : "questionmark.bubble.fill", tone: .warning, size: 36)
                VStack(alignment: .leading, spacing: 3) {
                    Text(isHighRisk ? "待你确认操作" : "Agent 正在等你补充信息")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(PlumColors.textPrimary)
                    Text(item.message)
                        .font(.caption)
                        .foregroundStyle(PlumColors.textMuted)
                        .lineLimit(2)
                }
                Spacer()
                Image(systemName: "chevron.right")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(PlumColors.brand)
            }
            .padding(14)
            .background(PlumColors.statusWarningSoft)
            .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
        }
        .buttonStyle(.plain)
    }

    // MARK: - Message Rendering

    @ViewBuilder
    private func messageView(_ msg: TaskMessage) -> some View {
        if msg.role == "user" {
            HStack {
                Spacer(minLength: 36)
                VStack(alignment: .trailing, spacing: 6) {
                    if let cmd = msg.slashCommand, !cmd.isEmpty {
                        PlumStatusTag("/\(cmd)", tone: .brand)
                    }
                    Text(msg.text)
                        .font(.subheadline)
                        .foregroundStyle(PlumColors.textPrimary)
                        .textSelection(.enabled)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 10)
                        .background(PlumColors.brandSoft)
                        .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))

                    if let atts = msg.attachments, !atts.isEmpty {
                        HStack(spacing: 6) {
                            ForEach(atts) { att in
                                Label(att.name, systemImage: att.isImage == true ? "photo" : "paperclip")
                                    .font(.caption2)
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 4)
                                    .background(PlumColors.paper)
                                    .clipShape(Capsule())
                            }
                        }
                    }

                    Text(PlumRelativeTime.format(epochMs: msg.at))
                        .font(.caption2)
                        .foregroundStyle(PlumColors.textMuted)
                }
            }
        } else if msg.role == "system" {
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 6) {
                    Image(systemName: "info.circle.fill")
                        .font(.caption)
                        .foregroundStyle(PlumColors.textMuted)
                    Text(msg.text)
                        .font(.caption)
                        .foregroundStyle(PlumColors.textMuted)
                        .textSelection(.enabled)
                }
                if let snap = msg.checksSnapshot {
                    Button {
                        activeSheet = .checks
                    } label: {
                        PlumStatusTag(
                            snap.allPassed ? "检查全部通过 (\(snap.results.count))" : "检查有失败项，点击查看",
                            tone: snap.allPassed ? .good : .danger
                        )
                    }
                    .buttonStyle(.plain)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(10)
            .background(PlumColors.sunken)
            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        } else {
            // Assistant / Oracle message with full reading width
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 6) {
                    MangosteenFlowerMark(size: 20)
                    Text(msg.effectiveModel ?? msg.model ?? msg.harness ?? "Agent")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(PlumColors.textMuted)
                    Spacer()
                    Text(PlumRelativeTime.format(epochMs: msg.at))
                        .font(.caption2)
                        .foregroundStyle(PlumColors.textMuted)
                }

                if let blocks = msg.blocks, !blocks.isEmpty {
                    ForEach(Array(blocks.enumerated()), id: \.offset) { idx, block in
                        blockView(block, id: "\(msg.id)-\(idx)")
                    }
                } else if !msg.text.isEmpty {
                    PlumMarkdownView(msg.text)
                }

                if let consult = msg.consultation {
                    consultationCard(consult)
                }

                if let report = msg.reviewReport {
                    Button {
                        activeSheet = .review
                    } label: {
                        HStack(spacing: 10) {
                            PlumGlyph("checkmark.seal", tone: report.verdict == "pass" ? .good : .warning, size: 30)
                            VStack(alignment: .leading, spacing: 2) {
                                Text("模型审查 · \(report.reviewerModel)")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(PlumColors.textPrimary)
                                Text(report.summary)
                                    .font(.caption2)
                                    .foregroundStyle(PlumColors.textMuted)
                                    .lineLimit(2)
                            }
                            Spacer()
                            Image(systemName: "chevron.right").font(.caption2).foregroundStyle(PlumColors.textMuted)
                        }
                        .padding(12)
                        .background(PlumColors.sunken)
                        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                    }
                    .buttonStyle(.plain)
                }

                if let questions = msg.questions, !questions.isEmpty {
                    PlumSoftButton("填写结构化回答（\(questions.count) 项）", systemImage: "list.bullet.clipboard", tone: .brand) {
                        activeSheet = .asyncQuestions(title: "请确认以下问题并回复 Agent", fields: questions)
                    }
                }
            }
            .padding(14)
            .background(PlumColors.paper)
            .clipShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
        }
    }

    @ViewBuilder
    private func blockView(_ block: TaskMessageBlock, id: String) -> some View {
        switch block.kind {
        case "steps":
            if let summary = block.summary {
                let expanded = expandedStepBlocks.contains(id)
                VStack(alignment: .leading, spacing: 6) {
                    Button {
                        if expanded { expandedStepBlocks.remove(id) } else { expandedStepBlocks.insert(id) }
                    } label: {
                        HStack(spacing: 6) {
                            Image(systemName: expanded ? "chevron.down" : "chevron.right")
                                .font(.caption2.weight(.semibold))
                            Text("执行步骤：读 \(summary.readFiles) · 改 \(summary.editedFiles.count) · 命令 \(summary.commandsRun)")
                                .font(.caption)
                            Spacer()
                            if summary.commandsFailed > 0 {
                                PlumStatusTag("\(summary.commandsFailed) 失败", tone: .danger)
                            }
                        }
                        .foregroundStyle(PlumColors.textMuted)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 7)
                        .background(PlumColors.sunken)
                        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                    }
                    .buttonStyle(.plain)

                    if expanded && !summary.editedFiles.isEmpty {
                        VStack(alignment: .leading, spacing: 3) {
                            ForEach(summary.editedFiles, id: \.self) { file in
                                Text("• \(file)")
                                    .font(.caption2.monospaced())
                                    .foregroundStyle(PlumColors.textMuted)
                            }
                        }
                        .padding(.leading, 10)
                    }
                }
            }
        case "qa":
            HStack(spacing: 8) {
                Image(systemName: "questionmark.circle").foregroundStyle(PlumColors.brand)
                VStack(alignment: .leading, spacing: 2) {
                    Text(block.title ?? "已确认问题").font(.caption.weight(.semibold))
                    if let ans = block.answerSummary, !ans.isEmpty {
                        Text(ans).font(.caption2).foregroundStyle(PlumColors.textMuted)
                    }
                }
            }
            .padding(8)
            .background(PlumColors.sunken)
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        default:
            if let text = block.text, !text.isEmpty {
                PlumMarkdownView(text)
            }
        }
    }

    private func consultationCard(_ report: TaskConsultationReport) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                PlumGlyph("stethoscope", tone: .info, size: 28)
                VStack(alignment: .leading, spacing: 1) {
                    Text("专家会诊 · \(report.oracleModel)")
                        .font(.caption.weight(.semibold))
                    Text(report.question)
                        .font(.caption2)
                        .foregroundStyle(PlumColors.textMuted)
                        .lineLimit(1)
                }
                Spacer()
            }
            PlumMarkdownView(report.summary.isEmpty ? report.markdown : report.summary)
            if let recs = report.recommendations, !recs.isEmpty {
                ForEach(recs) { rec in
                    Text("• \(rec.title)")
                        .font(.caption)
                        .foregroundStyle(PlumColors.textPrimary)
                }
            }
            PlumSoftButton("采纳会诊结论并填入输入框", systemImage: "arrow.turn.down.left", tone: .info) {
                let snippet = "请采纳专家会诊建议并实施：\n\(report.summary)"
                draftText = draftText.isEmpty ? snippet : "\(draftText)\n\n\(snippet)"
                appModel.showToast("已带入会诊结论，确认后点击发送")
            }
        }
        .padding(12)
        .background(PlumColors.statusInfoSoft)
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
    }

    private func liveStreamingCard(_ run: LiveRunSnapshot) -> some View {
        let liveText = appModel.liveTextByRun[run.id] ?? ""
        let liveThink = appModel.liveThinkingByRun[run.id] ?? ""
        let traces = appModel.liveTracesByRun[run.id] ?? []
        let phase = appModel.livePipelineByKey[key] ?? detailResponse?.pipelinePhase

        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                ProgressView().scaleEffect(0.85)
                Text(phase?.phase.map { "阶段：\($0)" } ?? "\(run.effectiveModel ?? run.model) 正在执行…")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(PlumColors.brand)
                Spacer()
                if let checkName = phase?.checkName, !checkName.isEmpty {
                    PlumStatusTag(checkName, tone: .info)
                }
            }

            if !liveThink.isEmpty {
                DisclosureGroup("思考过程（\(liveThink.count) 字）", isExpanded: $showLiveThinking) {
                    Text(liveThink)
                        .font(.caption)
                        .foregroundStyle(PlumColors.textMuted)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.top, 4)
                }
                .font(.caption.weight(.medium))
                .foregroundStyle(PlumColors.textMuted)
            }

            if !traces.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(traces.suffix(4)) { trace in
                        HStack(spacing: 6) {
                            Circle()
                                .fill(trace.isError ? PlumColors.statusDanger : PlumColors.statusInfo)
                                .frame(width: 6, height: 6)
                            Text(trace.summary)
                                .font(.caption2.monospaced())
                                .foregroundStyle(PlumColors.textMuted)
                                .lineLimit(1)
                        }
                    }
                }
                .padding(8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(PlumColors.sunken)
                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            }

            if !liveText.isEmpty {
                PlumMarkdownView(liveText)
            }
        }
        .padding(14)
        .background(PlumColors.paper)
        .clipShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .stroke(PlumColors.brand.opacity(0.25), lineWidth: 1)
        )
    }

    // MARK: - Queued Turns & 3-Layer Composer

    private func queuedTurnsStrip(_ queued: [QueuedTurn]) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text("排队等待执行（\(queued.count)）")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(PlumColors.textMuted)
                Spacer()
                Button("清空队列") {
                    Task {
                        try? await appModel.clearQueue(key: key)
                        await loadDetail()
                    }
                }
                .font(.caption2)
                .foregroundStyle(PlumColors.statusDanger)
            }
            ForEach(queued) { item in
                HStack(spacing: 8) {
                    Text(item.text)
                        .font(.caption)
                        .foregroundStyle(PlumColors.textPrimary)
                        .lineLimit(1)
                    Spacer()
                    Button("插队") {
                        Task {
                            try? await appModel.steerQueuedTurn(key: key, queuedId: item.id)
                            await loadDetail()
                        }
                    }
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(PlumColors.brand)

                    Button("编辑") {
                        editingQueuedText = item.text
                        activeSheet = .editQueued(item)
                    }
                    .font(.caption2)
                    .foregroundStyle(PlumColors.textMuted)

                    Button {
                        Task {
                            try? await appModel.deleteQueuedTurn(key: key, queuedId: item.id)
                            await loadDetail()
                        }
                    } label: {
                        Image(systemName: "xmark")
                            .font(.caption2)
                            .foregroundStyle(PlumColors.textMuted)
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(PlumColors.sunken)
                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(PlumColors.paper)
        .overlay(alignment: .top) { Divider() }
    }

    private var composerBar: some View {
        VStack(spacing: 8) {
            if !pendingImages.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(pendingImages) { img in
                            ZStack(alignment: .topTrailing) {
                                Image(uiImage: img.uiImage)
                                    .resizable()
                                    .scaledToFill()
                                    .frame(width: 48, height: 48)
                                    .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                                Button {
                                    pendingImages.removeAll { $0.id == img.id }
                                } label: {
                                    Image(systemName: "xmark.circle.fill")
                                        .font(.caption2)
                                        .foregroundStyle(.white, PlumColors.statusDanger)
                                }
                                .offset(x: 4, y: -4)
                            }
                        }
                    }
                    .padding(.horizontal, 14)
                }
            }

            HStack(spacing: 8) {
                Button {
                    composerMode = composerMode == "auto" ? "plan" : "auto"
                } label: {
                    Text(composerMode == "auto" ? "Auto" : "Plan")
                        .font(.caption2.weight(.semibold))
                        .padding(.horizontal, 9)
                        .padding(.vertical, 5)
                        .background(composerMode == "plan" ? PlumColors.brandSoft : PlumColors.sunken)
                        .foregroundStyle(composerMode == "plan" ? PlumColors.brand : PlumColors.textPrimary)
                        .clipShape(Capsule())
                }

                Button {
                    isConsultMode.toggle()
                } label: {
                    Text("/ask 会诊")
                        .font(.caption2.weight(.semibold))
                        .padding(.horizontal, 9)
                        .padding(.vertical, 5)
                        .background(isConsultMode ? PlumColors.statusInfoSoft : PlumColors.sunken)
                        .foregroundStyle(isConsultMode ? PlumColors.statusInfo : PlumColors.textMuted)
                        .clipShape(Capsule())
                }

                PhotosPicker(selection: $pickedPhotos, maxSelectionCount: 4, matching: .images) {
                    Image(systemName: "photo")
                        .font(.footnote)
                        .foregroundStyle(PlumColors.textMuted)
                        .padding(6)
                        .background(PlumColors.sunken)
                        .clipShape(Circle())
                }

                Spacer()

                if isRunning && isOnline {
                    Button {
                        showStopConfirm = true
                    } label: {
                        Label("停止", systemImage: "stop.fill")
                            .font(.caption2.weight(.semibold))
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(PlumColors.statusDangerSoft)
                            .foregroundStyle(PlumColors.statusDanger)
                            .clipShape(Capsule())
                    }
                }
            }
            .padding(.horizontal, 14)

            HStack(alignment: .bottom, spacing: 8) {
                TextField(
                    isConsultMode ? "向第二模型发起只读专家会诊…" : (isOnline ? "补充指令或追问…" : "离线草稿（联网后需手动发送）"),
                    text: $draftText,
                    axis: .vertical
                )
                .lineLimit(1...5)
                .padding(.horizontal, 12)
                .padding(.vertical, 9)
                .background(PlumColors.sunken)
                .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))

                if !isOnline {
                    Button {
                        appModel.saveDraft(runtimeId: key.runtimeId, projectId: key.projectId, taskId: key.taskId, text: draftText)
                        appModel.showToast("草稿已保存至本机")
                    } label: {
                        Image(systemName: "tray.and.arrow.down.fill")
                            .font(.subheadline.weight(.semibold))
                            .padding(10)
                            .background(PlumColors.sunken)
                            .foregroundStyle(PlumColors.brand)
                            .clipShape(Circle())
                    }
                    .disabled(draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                } else if isRunning && !isConsultMode {
                    Menu {
                        Button("排队发送（本轮结束后执行）") {
                            Task { await dispatchComposer(modeDispatch: "queue") }
                        }
                        Button("插队引导（立即注入当前轮次）") {
                            Task { await dispatchComposer(modeDispatch: "steer") }
                        }
                    } label: {
                        Image(systemName: "text.badge.plus")
                            .font(.subheadline.weight(.semibold))
                            .padding(10)
                            .background(PlumColors.brand)
                            .foregroundStyle(PlumColors.brandOnSolid)
                            .clipShape(Circle())
                    }
                    .disabled(isSending || draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                } else {
                    Button {
                        Task { await dispatchComposer(modeDispatch: "send") }
                    } label: {
                        if isSending {
                            ProgressView()
                                .tint(PlumColors.brandOnSolid)
                                .padding(10)
                                .background(PlumColors.brand)
                                .clipShape(Circle())
                        } else {
                            Image(systemName: isConsultMode ? "stethoscope" : "arrow.up")
                                .font(.subheadline.weight(.bold))
                                .padding(10)
                                .background(PlumColors.brand)
                                .foregroundStyle(PlumColors.brandOnSolid)
                                .clipShape(Circle())
                        }
                    }
                    .disabled(isSending || draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
            .padding(.horizontal, 14)
        }
        .padding(.vertical, 10)
        .background(PlumColors.paper)
        .overlay(alignment: .top) { Divider() }
    }

    // MARK: - Tool Sheet Router

    @ViewBuilder
    private func toolSheetContent(_ sheet: ActiveToolSheet) -> some View {
        switch sheet {
        case .menu:
            taskToolsMenuSheet
        case .plan:
            PlanDocumentView(
                appModel: appModel,
                key: key,
                initialMarkdown: detail?.planMarkdown ?? "",
                onQuoteStep: { step in
                    draftText = draftText.isEmpty ? step : "\(draftText)\n\(step)"
                    activeSheet = nil
                    appModel.showToast("已引用方案步骤到输入框")
                },
                onExecutePlan: {
                    activeSheet = nil
                    Task {
                        try? await appModel.sendTurn(key: key, text: "请严格按照当前确认的方案开始实施。", mode: "auto", dispatch: "send")
                        await loadDetail()
                    }
                }
            )
        case .runs:
            RunsHistoryView(appModel: appModel, key: key, runs: taskState?.runs ?? [])
        case .diff:
            DiffViewerView(appModel: appModel, key: key) { citation in
                draftText = draftText.isEmpty ? "请查看 `\(citation)`：" : "\(draftText)\n请查看 `\(citation)`："
                activeSheet = nil
                appModel.showToast("已引用代码位置到输入框")
            }
        case .checks:
            ChecksPanelView(appModel: appModel, key: key, snapshot: taskState?.latestChecks) { fixPrompt in
                draftText = fixPrompt
                activeSheet = nil
                appModel.showToast("已填入失败检查上下文，确认后发送")
            }
        case .review:
            ReviewReportView(
                appModel: appModel,
                key: key,
                report: taskState?.latestReview,
                currentCodeTreeHash: detail?.currentCodeTreeHash
            ) { fixPrompt in
                draftText = fixPrompt
                activeSheet = nil
                appModel.showToast("已填入勾选的审查建议，确认后发送")
            }
        case .delivery:
            DeliveryConfirmView(
                appModel: appModel,
                key: key,
                taskDetail: detail
            ) {
                activeSheet = nil
                Task { await loadDetail() }
            }
        case .handoff:
            HandoffTaskView(appModel: appModel, key: key) { newTaskId in
                activeSheet = nil
                appModel.showToast("已交接并创建新任务 \(newTaskId)")
            }
        case .promote:
            PromoteToProjectSheet(
                appModel: appModel,
                key: key,
                currentTitle: taskState?.title ?? "通用对话"
            ) { _, _ in
                activeSheet = nil
            }
        case .filesPreview:
            FilesAndPreviewView(appModel: appModel, key: key, isGeneral: isGeneral)
        case .terminalBoundary:
            TerminalBoundaryView(presentedAsSheet: true)
        case .asyncQuestions(let title, let fields):
            NavigationStack {
                QuestionFormView(appModel: appModel, key: key, title: title, fields: fields) { formattedReply in
                    draftText = formattedReply
                    Task { await dispatchComposer(modeDispatch: "send") }
                }
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("取消") { activeSheet = nil }
                    }
                }
            }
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
                                try? await appModel.editQueuedTurn(key: key, queuedId: item.id, text: updated)
                                activeSheet = nil
                                await loadDetail()
                            }
                        }
                    }
                }
            }
            .presentationDetents([.medium])
        }
    }

    private var taskToolsMenuSheet: some View {
        NavigationStack {
            List {
                Section("审阅与诊断") {
                    toolRow(icon: "doc.text", tone: .brand, title: "方案阅读与编辑", subtitle: detail?.planMarkdown != nil ? "已生成 plan.md" : "尚未编写方案") {
                        activeSheet = .plan
                    }
                    toolRow(icon: "clock.arrow.circlepath", tone: .info, title: "运行记录与工具轨迹", subtitle: "\(taskState?.runs.count ?? 0) 轮历史运行") {
                        activeSheet = .runs
                    }
                    if !isGeneral {
                        toolRow(icon: "doc.badge.gearshape", tone: .good, title: "代码改动 Diff", subtitle: "+\(detail?.diffStats.additions ?? 0) -\(detail?.diffStats.deletions ?? 0) · \(detail?.diffStats.filesChanged ?? 0) 个文件") {
                            activeSheet = .diff
                        }
                        toolRow(icon: "checkmark.circle", tone: taskState?.latestChecks?.allPassed == false ? .danger : .good, title: "项目检查", subtitle: taskState?.latestChecks?.allPassed == true ? "全部通过" : "查看或重跑检查命令") {
                            activeSheet = .checks
                        }
                        toolRow(icon: "sparkles.rectangle.stack", tone: .warning, title: "模型审查报告", subtitle: taskState?.latestReview?.summary ?? "查看异构模型审查结果") {
                            activeSheet = .review
                        }
                    }
                }

                Section("交付与延续") {
                    if !isGeneral {
                        toolRow(icon: "paperplane.circle.fill", tone: .brand, title: "交付代码（PR / 合入）", subtitle: "透明检查信号 + Face ID 确认") {
                            activeSheet = .delivery
                        }
                    } else {
                        toolRow(icon: "folder.badge.plus", tone: .brand, title: "转入代码项目", subtitle: "保留方案与上下文，分配独立 Worktree") {
                            activeSheet = .promote
                        }
                    }
                    toolRow(icon: "arrow.triangle.branch", tone: .info, title: "交接新任务（Handoff）", subtitle: "压缩上下文并开启后续任务") {
                        activeSheet = .handoff
                    }
                    toolRow(icon: "doc.text.magnifyingglass", tone: .muted, title: "文件浏览与受控预览", subtitle: "只读查看仓库文件与沙箱预览状态") {
                        activeSheet = .filesPreview
                    }
                    toolRow(icon: "terminal", tone: .muted, title: "为什么没有远程终端？", subtitle: "查看移动端安全权限边界") {
                        activeSheet = .terminalBoundary
                    }
                }

                if let state = taskState {
                    Section("任务状态") {
                        if state.status == "open" {
                            Button(role: .destructive) {
                                Task {
                                    try? await appModel.closeTask(key: key)
                                    activeSheet = nil
                                    await loadDetail()
                                }
                            } label: {
                                Label("结束此任务", systemImage: "archivebox")
                            }
                        } else {
                            Button {
                                Task {
                                    try? await appModel.reopenTask(key: key)
                                    activeSheet = nil
                                    await loadDetail()
                                }
                            } label: {
                                Label("重新打开任务", systemImage: "arrow.uturn.backward")
                            }
                        }
                    }
                }
            }
            .navigationTitle("任务工具")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { activeSheet = nil }
                }
            }
        }
        .presentationDetents([.medium, .large])
    }

    private func toolRow(icon: String, tone: PlumTone, title: String, subtitle: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 12) {
                PlumGlyph(icon, tone: tone, size: 32)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(PlumColors.textPrimary)
                    Text(subtitle).font(.caption).foregroundStyle(PlumColors.textMuted).lineLimit(1)
                }
            }
        }
    }

    // MARK: - Actions

    private func loadDetail() async {
        isLoading = true
        errorText = nil
        do {
            let res = try await appModel.fetchTaskDetail(key: key)
            detailResponse = res
            composerMode = res.detail.state.mode
        } catch {
            errorText = error.localizedDescription
        }
        isLoading = false
    }

    private func loadPickedImages(_ items: [PhotosPickerItem]) async {
        var loaded: [PendingImageItem] = []
        for (idx, item) in items.enumerated() {
            if let raw = try? await item.loadTransferable(type: Data.self),
               let img = UIImage(data: raw),
               let jpeg = img.jpegData(compressionQuality: 0.78) {
                loaded.append(PendingImageItem(name: "attach-\(idx + 1).jpg", data: jpeg, uiImage: img))
            }
        }
        pendingImages = loaded
    }

    private func dispatchComposer(modeDispatch: String) async {
        let text = draftText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        isSending = true
        defer { isSending = false }

        do {
            if isConsultMode {
                _ = try await appModel.consultOracle(key: key, question: text)
                isConsultMode = false
            } else {
                var stagedIds: [String] = []
                if !pendingImages.isEmpty {
                    let uploaded = try await appModel.uploadAttachments(
                        runtimeId: key.runtimeId,
                        files: pendingImages.map { ($0.name, $0.data) }
                    )
                    stagedIds = uploaded.map(\.id)
                }
                _ = try await appModel.sendTurn(
                    key: key,
                    text: text,
                    mode: composerMode,
                    dispatch: modeDispatch,
                    stagedAttachmentIds: stagedIds
                )
            }
            draftText = ""
            pendingImages.removeAll()
            pickedPhotos.removeAll()
            appModel.saveDraft(runtimeId: key.runtimeId, projectId: key.projectId, taskId: key.taskId, text: "")
            await loadDetail()
        } catch {
            appModel.showToast(error.localizedDescription)
        }
    }

    private func stopCurrentRun() async {
        do {
            try await appModel.stopRun(key: key, runId: activeRunId)
            appModel.showToast("已发送停止信号")
            await loadDetail()
        } catch {
            appModel.showToast(error.localizedDescription)
        }
    }
}
