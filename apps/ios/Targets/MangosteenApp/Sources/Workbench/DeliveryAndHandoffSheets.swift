import MangosteenDesignSystem
import MangosteenProtocol
import SwiftUI

/// Pre-Flight Delivery Sheet: compact 3-cell transparent readiness strip,
/// PR / Local Merge / Commit modes, AI summary autofill, push retry / PR sync, and Face ID gate.
struct DeliveryConfirmSheet: View {
    enum DeliveryMode: String, CaseIterable {
        case pr = "创建 PR"
        case merge = "合入主干"
        case commit = "仅提交"
    }

    @Environment(\.dismiss) private var dismiss
    let store: WorkspaceStore
    let key: RuntimeTaskKey
    let taskDetail: TaskDetail?
    let onDelivered: () -> Void

    @State private var mode: DeliveryMode = .pr
    @State private var prTitle = ""
    @State private var commitMessage = ""
    @State private var prBody = ""
    @State private var pushAfterAction = false
    @State private var diffInfo: TaskDiffResponse? = nil
    @State private var overlapsCount = 0
    @State private var isSuggesting = false
    @State private var isSubmitting = false
    @State private var showConfirmDialog = false
    @State private var errorText: String? = nil

    private var canDeliver: Bool {
        store.sessions.runtime(for: key.runtimeId)?.policy.canDeliver == true
    }

    private var checksPassed: Bool? {
        taskDetail?.state.latestChecks?.allPassed
    }

    private var reviewVerdict: String? {
        taskDetail?.state.latestReview?.verdict
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 16) {
                    if !canDeliver {
                        HStack(spacing: 10) {
                            Image(systemName: "lock.fill").foregroundStyle(PlumColors.warning.raw)
                            Text("当前配对策略未开启移动端交付权限，仅可预览交付信息。")
                                .font(.caption)
                                .foregroundStyle(PlumColors.warning.text)
                        }
                        .padding(12)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(PlumColors.warning.soft, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    }

                    // Existing delivery receipt card (e.g. open PR sync or push retry)
                    if let existing = taskDetail?.state.delivery {
                        existingDeliveryCard(existing)
                    }

                    // Compact 3-cell horizontal transparent readiness strip (zero bureaucratic blocking)
                    readinessStrip

                    Picker("交付方式", selection: $mode) {
                        ForEach(DeliveryMode.allCases, id: \.self) { m in
                            Text(m.rawValue).tag(m)
                        }
                    }
                    .pickerStyle(.segmented)

                    PlumInsetGroup {
                        VStack(alignment: .leading, spacing: 12) {
                            HStack {
                                Text(mode == .pr ? "PR 标题与说明" : "提交信息")
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(PlumColors.textPrimary)
                                Spacer()
                                Button {
                                    Task { await loadSuggestion() }
                                } label: {
                                    if isSuggesting {
                                        PlumShimmerLabel("生成中…").font(.caption.weight(.semibold))
                                    } else {
                                        Label("AI 生成说明", systemImage: "sparkles")
                                            .font(.caption.weight(.semibold))
                                            .foregroundStyle(PlumColors.brand)
                                    }
                                }
                                .buttonStyle(.plain)
                                .disabled(isSuggesting)
                            }

                            if mode == .pr {
                                TextField("PR 标题", text: $prTitle)
                                    .font(.subheadline)
                                    .padding(10)
                                    .background(PlumColors.surfaceSunken, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                            }

                            TextField("Commit 说明", text: $commitMessage)
                                .font(.subheadline)
                                .padding(10)
                                .background(PlumColors.surfaceSunken, in: RoundedRectangle(cornerRadius: 10, style: .continuous))

                            if mode == .pr {
                                TextEditor(text: $prBody)
                                    .font(.subheadline)
                                    .frame(minHeight: 100)
                                    .scrollContentBackground(.hidden)
                                    .padding(8)
                                    .background(PlumColors.surfaceSunken, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                            } else {
                                Toggle("完成后同步推送至远端", isOn: $pushAfterAction)
                                    .font(.subheadline)
                                    .tint(PlumColors.brand)
                            }
                        }
                        .padding(16)
                    }

                    if let errorText {
                        Text(errorText)
                            .font(.footnote)
                            .foregroundStyle(PlumColors.danger.text)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }

                    PlumPrimaryButton(
                        submitTitle,
                        systemImage: store.requireFaceIDForSensitiveActions ? "faceid" : "paperplane.fill",
                        isLoading: isSubmitting
                    ) {
                        showConfirmDialog = true
                    }
                    .disabled(!canDeliver || isSubmitting || commitMessage.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
                .padding(PlumSpacing.lg)
            }
            .background(PlumColors.surfaceNavigator.ignoresSafeArea())
            .navigationTitle("交付代码")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
            }
            .task {
                await preloadContext()
            }
            .confirmationDialog(confirmDialogTitle, isPresented: $showConfirmDialog, titleVisibility: .visible) {
                Button(submitTitle) {
                    Task { await executeDelivery() }
                }
                Button("取消", role: .cancel) {}
            } message: {
                Text("将校验当前代码树快照并幂等提交，避免交付过时改动。")
            }
        }
    }

    private var submitTitle: String {
        if isSubmitting { return "正在交付…" }
        switch mode {
        case .pr: return "确认并创建 PR"
        case .merge: return "确认并合入主干"
        case .commit: return "确认并提交改动"
        }
    }

    private var confirmDialogTitle: String {
        switch mode {
        case .pr: return "确认创建或更新 Pull Request？"
        case .merge: return "确认合入本地主分支？"
        case .commit: return "确认整理并提交当前分支改动？"
        }
    }

    private var readinessStrip: some View {
        HStack(spacing: 8) {
            signalCell(
                title: "检查",
                value: checksPassed == true ? "已通过" : (checksPassed == false ? "有失败" : "未运行"),
                tone: checksPassed == true ? .success : (checksPassed == false ? .danger : .muted)
            )
            signalCell(
                title: "审查",
                value: reviewVerdict == "pass" ? "已通过" : (reviewVerdict != nil ? "有建议" : "未审查"),
                tone: reviewVerdict == "pass" ? .success : (reviewVerdict != nil ? .warning : .muted)
            )
            signalCell(
                title: "冲突",
                value: overlapsCount == 0 ? "无重叠" : "\(overlapsCount) 处",
                tone: overlapsCount == 0 ? .success : .warning
            )
        }
    }

    private func signalCell(title: String, value: String, tone: PlumTone) -> some View {
        VStack(spacing: 4) {
            Text(title)
                .font(.caption2)
                .foregroundStyle(PlumColors.textTertiary)
            Text(value)
                .font(.caption.weight(.semibold))
                .foregroundStyle(tone.text)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 10)
        .background(PlumColors.surfacePaper, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    }

    private func existingDeliveryCard(_ delivery: TaskDeliveryState) -> some View {
        PlumInsetGroup {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Text(delivery.pr != nil ? "已关联 PR #\(delivery.pr!.number)" : "已有交付提交")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(PlumColors.textPrimary)
                    Spacer()
                    if let hash = delivery.shortHash {
                        Text(hash).font(.caption.monospaced()).foregroundStyle(PlumColors.textSecondary)
                    }
                }

                HStack(spacing: 10) {
                    if let pr = delivery.pr {
                        if let url = URL(string: pr.url) {
                            Link(destination: url) {
                                Label("打开 PR", systemImage: "arrow.up.right.square")
                                    .font(.caption.weight(.semibold))
                            }
                        }
                        Spacer()
                        Button("同步 PR 状态") {
                            Task {
                                _ = try? await store.syncPr(key: key)
                                PlumHaptics.light()
                                onDelivered()
                            }
                        }
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(PlumColors.brand)
                    } else if delivery.pushedToRemote == false {
                        Text("尚未推送到远端").font(.caption).foregroundStyle(PlumColors.warning.text)
                        Spacer()
                        Button("重试推送") {
                            Task {
                                do {
                                    _ = try await store.deliverPush(key: key, expectedCommitHash: delivery.commitHash)
                                    PlumHaptics.success()
                                    onDelivered()
                                } catch {
                                    errorText = error.localizedDescription
                                }
                            }
                        }
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(PlumColors.brand)
                    }
                }
            }
            .padding(14)
        }
    }

    private func preloadContext() async {
        async let diffReq = try? store.fetchDiff(key: key)
        async let overlapReq = try? store.fetchOverlaps(runtimeId: key.runtimeId, projectId: key.projectId)
        let (diff, overlaps) = await (diffReq, overlapReq)
        diffInfo = diff
        if let diff {
            if commitMessage.isEmpty { commitMessage = diff.suggestedCommitMessage }
            if prTitle.isEmpty { prTitle = diff.suggestedPrTitle }
            if diff.hasOriginRemote == false { mode = .merge }
        }
        overlapsCount = overlaps?.overlaps[key.taskId]?.count ?? 0
    }

    private func loadSuggestion() async {
        isSuggesting = true
        defer { isSuggesting = false }
        if let sug = try? await store.fetchDeliverySuggest(key: key) {
            if !sug.subject.isEmpty {
                commitMessage = sug.subject
                prTitle = sug.subject
            }
            prBody = !sug.prBody.isEmpty ? sug.prBody : sug.body
            PlumHaptics.light()
        }
    }

    private func executeDelivery() async {
        if store.requireFaceIDForSensitiveActions {
            let ok = await store.sessions.authenticateBiometrics(reason: "验证身份以确认代码交付")
            guard ok else {
                PlumHaptics.warning()
                errorText = "未通过 Face ID 验证"
                return
            }
        }
        isSubmitting = true
        errorText = nil
        do {
            switch mode {
            case .pr:
                _ = try await store.deliverPr(
                    key: key,
                    commitMessage: commitMessage,
                    prTitle: prTitle.isEmpty ? commitMessage : prTitle,
                    prBody: prBody,
                    baseBranch: diffInfo?.baseBranch,
                    expectedCodeTreeHash: taskDetail?.currentCodeTreeHash
                )
            case .merge:
                _ = try await store.deliverMerge(
                    key: key,
                    commitMessage: commitMessage,
                    targetBranch: diffInfo?.baseBranch,
                    push: pushAfterAction,
                    expectedCodeTreeHash: taskDetail?.currentCodeTreeHash
                )
            case .commit:
                _ = try await store.deliverCommit(
                    key: key,
                    commitMessage: commitMessage,
                    push: pushAfterAction,
                    expectedCodeTreeHash: taskDetail?.currentCodeTreeHash
                )
            }
            PlumHaptics.success()
            store.showBanner("交付完成", isError: false)
            onDelivered()
            dismiss()
        } catch {
            PlumHaptics.error()
            errorText = error.localizedDescription
            isSubmitting = false
        }
    }
}

/// Task Handoff Sheet with natural user-facing Git origin labels (zero leaked internal enum strings).
struct HandoffTaskSheet: View {
    @Environment(\.dismiss) private var dismiss
    let store: WorkspaceStore
    let key: RuntimeTaskKey
    let onCreated: (String) -> Void

    @State private var preview: TaskHandoffPreview? = nil
    @State private var title = ""
    @State private var briefMarkdown = ""
    @State private var originMode = "clean_base"
    @State private var copyPlan = true
    @State private var closeSource = false
    @State private var initialPrompt = ""
    @State private var isLoading = false
    @State private var isSubmitting = false
    @State private var errorText: String? = nil

    var body: some View {
        NavigationStack {
            Form {
                if isLoading {
                    ProgressView("正在整理交接简报…")
                } else {
                    Section("新任务简报") {
                        TextField("新任务标题", text: $title)
                        TextEditor(text: $briefMarkdown)
                            .frame(minHeight: 130)
                            .font(.caption)
                    }

                    if preview?.isGitRepo == true && preview?.isGeneral == false {
                        Section("代码起点") {
                            Picker("起点方式", selection: $originMode) {
                                Text("从主干全新开始").tag("clean_base")
                                if preview?.canCarryCurrentBranch == true {
                                    Text("沿用当前分支提交").tag("current_branch")
                                }
                                if preview?.canCarryCurrentState == true {
                                    Text("带走当前未提交改动").tag("current_state")
                                }
                            }
                        }
                    }

                    Section("交接选项") {
                        Toggle("携带当前实施计划", isOn: $copyPlan).tint(PlumColors.brand)
                        Toggle("交接后关闭原任务", isOn: $closeSource).tint(PlumColors.brand)
                    }

                    Section("首条实施指令（可选）") {
                        TextField("留空则仅创建交接任务", text: $initialPrompt, axis: .vertical)
                            .lineLimit(2...4)
                    }

                    if let errorText {
                        Section {
                            Text(errorText).font(.footnote).foregroundStyle(PlumColors.danger.text)
                        }
                    }
                }
            }
            .scrollContentBackground(.hidden)
            .background(PlumColors.surfaceNavigator.ignoresSafeArea())
            .navigationTitle("交接新任务")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(isSubmitting ? "创建中…" : "创建") {
                        submit()
                    }
                    .disabled(isLoading || isSubmitting || title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
            .task {
                isLoading = true
                do {
                    let p = try await store.fetchHandoffPreview(key: key)
                    preview = p
                    title = p.suggestedTitle
                    briefMarkdown = p.briefMarkdown
                } catch {
                    errorText = error.localizedDescription
                }
                isLoading = false
            }
        }
    }

    private func submit() {
        isSubmitting = true
        errorText = nil
        Task {
            do {
                let detail = try await store.createHandoff(
                    key: key,
                    title: title,
                    briefMarkdown: briefMarkdown,
                    originMode: originMode,
                    copyPlan: copyPlan,
                    closeSource: closeSource,
                    initialPrompt: initialPrompt
                )
                PlumHaptics.success()
                dismiss()
                onCreated(detail.state.id)
            } catch {
                PlumHaptics.error()
                errorText = error.localizedDescription
                isSubmitting = false
            }
        }
    }
}

/// Promote a General Workspace conversation into a concrete code project worktree.
struct PromoteToProjectSheet: View {
    @Environment(\.dismiss) private var dismiss
    let store: WorkspaceStore
    let key: RuntimeTaskKey
    let currentTitle: String
    let onPromoted: (RuntimeTaskKey, String) -> Void

    @State private var selectedProjectId = ""
    @State private var title: String
    @State private var useWorktree = true
    @State private var closeSource = false
    @State private var initialPrompt = ""
    @State private var isSubmitting = false
    @State private var errorText: String? = nil

    init(store: WorkspaceStore, key: RuntimeTaskKey, currentTitle: String, onPromoted: @escaping (RuntimeTaskKey, String) -> Void) {
        self.store = store
        self.key = key
        self.currentTitle = currentTitle
        self.onPromoted = onPromoted
        self._title = State(initialValue: currentTitle)
    }

    private var candidateProjects: [MobileProjectSummary] {
        store.snapshotsByRuntime[key.runtimeId]?.projects ?? []
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("目标代码项目") {
                    if candidateProjects.isEmpty {
                        Text("当前设备没有可用代码项目")
                            .foregroundStyle(PlumColors.textSecondary)
                    } else {
                        Picker("选择项目", selection: $selectedProjectId) {
                            ForEach(candidateProjects, id: \.id) { proj in
                                Text(proj.name).tag(proj.id)
                            }
                        }
                    }
                    TextField("新任务标题", text: $title)
                }

                Section("工作区") {
                    Toggle("创建独立工作区", isOn: $useWorktree).tint(PlumColors.brand)
                    Toggle("转入后关闭原通用对话", isOn: $closeSource).tint(PlumColors.brand)
                }

                Section("首条实施指令（可选）") {
                    TextField("留空则仅迁移上下文与方案", text: $initialPrompt, axis: .vertical)
                        .lineLimit(2...4)
                }

                if let errorText {
                    Section {
                        Text(errorText).font(.footnote).foregroundStyle(PlumColors.danger.text)
                    }
                }
            }
            .scrollContentBackground(.hidden)
            .background(PlumColors.surfaceNavigator.ignoresSafeArea())
            .navigationTitle("转入代码项目")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(isSubmitting ? "转入中…" : "确认转入") {
                        submit()
                    }
                    .disabled(isSubmitting || selectedProjectId.isEmpty)
                }
            }
            .onAppear {
                if selectedProjectId.isEmpty {
                    selectedProjectId = candidateProjects.first?.id ?? ""
                }
            }
        }
    }

    private func submit() {
        isSubmitting = true
        errorText = nil
        Task {
            do {
                let res = try await store.promoteGeneralTask(
                    runtimeId: key.runtimeId,
                    sourceTaskId: key.taskId,
                    targetProjectId: selectedProjectId,
                    title: title,
                    useWorktree: useWorktree,
                    closeSource: closeSource,
                    initialPrompt: initialPrompt
                )
                let newKey = RuntimeTaskKey(runtimeId: key.runtimeId, projectId: res.projectId, taskId: res.detail.state.id)
                PlumHaptics.success()
                dismiss()
                onPromoted(newKey, res.projectName)
            } catch {
                PlumHaptics.error()
                errorText = error.localizedDescription
                isSubmitting = false
            }
        }
    }
}
