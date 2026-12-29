import MangosteenDesignSystem
import MangosteenProtocol
import SwiftUI

/// Screen #13: Delivery Confirmation (Create PR / Local Squash Merge) with transparent
/// Checks / Review / Overlap signals, `canDeliver` capability guard, AI prefill, and Face ID gate.
struct DeliveryConfirmView: View {
    enum DeliveryMode: String, CaseIterable {
        case pr = "创建 PR"
        case merge = "本地合入主分支"
    }

    @Environment(\.dismiss) private var dismiss
    let appModel: AppModel
    let key: RuntimeTaskKey
    let taskDetail: TaskDetail?
    var onDelivered: () -> Void

    @State private var mode: DeliveryMode = .pr
    @State private var prTitle: String = ""
    @State private var commitMessage: String = ""
    @State private var prBody: String = ""
    @State private var pushAfterMerge = false
    @State private var diffInfo: TaskDiffResponse? = nil
    @State private var overlapsCount = 0
    @State private var isLoadingSuggest = false
    @State private var isSubmitting = false
    @State private var showFinalConfirm = false
    @State private var errorText: String? = nil

    private var canDeliver: Bool {
        appModel.runtime(for: key.runtimeId)?.policy.canDeliver == true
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
                        PlumCard {
                            HStack(alignment: .top, spacing: 12) {
                                PlumGlyph("lock.fill", tone: .warning, size: 36)
                                VStack(alignment: .leading, spacing: 4) {
                                    Text("未授予移动端交付权限")
                                        .font(.subheadline.weight(.semibold))
                                    Text("当前设备配对策略未开启 `canDeliver`。你可以预览交付信息，如需从手机直接创建 PR 或合入分支，请在电脑端重新授权。")
                                        .font(.caption)
                                        .foregroundStyle(PlumColors.textMuted)
                                }
                            }
                            .padding(16)
                        }
                    }

                    // Transparent pre-delivery signals (never hard-blocking, always honest)
                    PlumCard {
                        VStack(alignment: .leading, spacing: 10) {
                            Text("交付前状态信号")
                                .font(.footnote.weight(.semibold))
                                .foregroundStyle(PlumColors.textMuted)
                            signalRow(
                                label: "项目检查",
                                status: checksPassed == true ? "已通过" : (checksPassed == false ? "存在失败项" : "尚未运行"),
                                tone: checksPassed == true ? .good : (checksPassed == false ? .danger : .muted)
                            )
                            Divider()
                            signalRow(
                                label: "模型审查",
                                status: reviewVerdict == "pass" ? "无严重风险" : (reviewVerdict != nil ? "有待关注项" : "尚未审查"),
                                tone: reviewVerdict == "pass" ? .good : (reviewVerdict != nil ? .warning : .muted)
                            )
                            Divider()
                            signalRow(
                                label: "并行工作区冲突",
                                status: overlapsCount == 0 ? "无文件重叠" : "\(overlapsCount) 个重叠提示",
                                tone: overlapsCount == 0 ? .good : .warning
                            )
                            if let hash = taskDetail?.currentCodeTreeHash, !hash.isEmpty {
                                Divider()
                                HStack {
                                    Text("代码快照校验").font(.caption).foregroundStyle(PlumColors.textMuted)
                                    Spacer()
                                    Text(String(hash.prefix(12)))
                                        .font(.caption.monospaced())
                                        .foregroundStyle(PlumColors.textPrimary)
                                }
                            }
                        }
                        .padding(16)
                    }

                    Picker("交付方式", selection: $mode) {
                        ForEach(DeliveryMode.allCases, id: \.self) { m in
                            Text(m.rawValue).tag(m)
                        }
                    }
                    .pickerStyle(.segmented)

                    PlumCard {
                        VStack(alignment: .leading, spacing: 12) {
                            HStack {
                                Text(mode == .pr ? "PR 标题与说明" : "提交信息")
                                    .font(.subheadline.weight(.semibold))
                                Spacer()
                                Button {
                                    Task { await loadSuggestion() }
                                } label: {
                                    Label(isLoadingSuggest ? "生成中…" : "AI 自动摘要", systemImage: "sparkles")
                                        .font(.caption.weight(.semibold))
                                        .foregroundStyle(PlumColors.brand)
                                }
                                .disabled(isLoadingSuggest)
                            }

                            if mode == .pr {
                                TextField("PR 标题", text: $prTitle)
                                    .padding(10)
                                    .background(PlumColors.sunken)
                                    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                            }

                            TextField("Commit 提交说明", text: $commitMessage)
                                .padding(10)
                                .background(PlumColors.sunken)
                                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))

                            if mode == .pr {
                                TextEditor(text: $prBody)
                                    .frame(minHeight: 110)
                                    .scrollContentBackground(.hidden)
                                    .padding(10)
                                    .background(PlumColors.sunken)
                                    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                            } else {
                                Toggle("合入后同步推送到远端（git push）", isOn: $pushAfterMerge)
                                    .font(.subheadline)
                                    .tint(PlumColors.brand)
                            }
                        }
                        .padding(16)
                    }

                    if let errorText {
                        Text(errorText)
                            .font(.footnote)
                            .foregroundStyle(PlumColors.statusDanger)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }

                    PlumPrimaryButton(
                        isSubmitting ? "正在交付…" : (mode == .pr ? "确认并创建 PR" : "确认并合入分支"),
                        systemImage: appModel.requireFaceIDForSensitiveActions ? "faceid" : "paperplane.fill",
                        isLoading: isSubmitting
                    ) {
                        showFinalConfirm = true
                    }
                    .disabled(!canDeliver || isSubmitting || commitMessage.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
                .padding()
            }
            .background(PlumColors.canvas.ignoresSafeArea())
            .navigationTitle("交付确认")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
            }
            .task {
                await preloadContext()
            }
            .confirmationDialog(
                mode == .pr ? "确认创建或更新 Pull Request？" : "确认本地 Squash 合入主分支？",
                isPresented: $showFinalConfirm,
                titleVisibility: .visible
            ) {
                Button(mode == .pr ? "确认创建 PR" : "确认合入主分支") {
                    Task { await executeDelivery() }
                }
                Button("取消", role: .cancel) {}
            } message: {
                Text("系统将校验代码快照哈希（防止交付过时改动）并执行幂等提交。")
            }
        }
    }

    private func signalRow(label: String, status: String, tone: PlumTone) -> some View {
        HStack {
            Text(label).font(.subheadline).foregroundStyle(PlumColors.textPrimary)
            Spacer()
            PlumStatusTag(status, tone: tone)
        }
    }

    private func preloadContext() async {
        async let diffReq = try? appModel.fetchDiff(key: key)
        async let overlapReq = try? appModel.fetchOverlaps(runtimeId: key.runtimeId, projectId: key.projectId)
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
        isLoadingSuggest = true
        if let sug = try? await appModel.fetchDeliverySuggest(key: key) {
            if !sug.subject.isEmpty {
                commitMessage = sug.subject
                prTitle = sug.subject
            }
            if !sug.prBody.isEmpty {
                prBody = sug.prBody
            } else if !sug.body.isEmpty {
                prBody = sug.body
            }
        }
        isLoadingSuggest = false
    }

    private func executeDelivery() async {
        if appModel.requireFaceIDForSensitiveActions {
            let ok = await appModel.authenticateBiometrics(reason: "验证身份以确认代码交付")
            guard ok else {
                errorText = "未通过 Face ID 验证，已取消交付"
                return
            }
        }
        isSubmitting = true
        errorText = nil
        do {
            if mode == .pr {
                _ = try await appModel.deliverPr(
                    key: key,
                    commitMessage: commitMessage,
                    prTitle: prTitle.isEmpty ? commitMessage : prTitle,
                    prBody: prBody,
                    baseBranch: diffInfo?.baseBranch,
                    expectedCodeTreeHash: taskDetail?.currentCodeTreeHash
                )
                appModel.showToast("PR 交付成功")
            } else {
                _ = try await appModel.deliverMerge(
                    key: key,
                    commitMessage: commitMessage,
                    targetBranch: diffInfo?.baseBranch,
                    push: pushAfterMerge,
                    expectedCodeTreeHash: taskDetail?.currentCodeTreeHash
                )
                appModel.showToast("分支合入成功")
            }
            onDelivered()
            dismiss()
        } catch {
            errorText = error.localizedDescription
            isSubmitting = false
        }
    }
}

/// Screen #28: Task Handoff (compress context into a fresh task with 3 Git origin choices).
struct HandoffTaskView: View {
    @Environment(\.dismiss) private var dismiss
    let appModel: AppModel
    let key: RuntimeTaskKey
    var onCreated: (String) -> Void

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
                    Section("新任务信息") {
                        TextField("新任务标题", text: $title)
                        TextEditor(text: $briefMarkdown)
                            .frame(minHeight: 130)
                            .font(.caption)
                    }

                    if preview?.isGitRepo == true && preview?.isGeneral == false {
                        Section("Git 代码起点") {
                            Picker("代码起点", selection: $originMode) {
                                Text("干净基准分支（clean_base）").tag("clean_base")
                                if preview?.canCarryCurrentBranch == true {
                                    Text("沿用当前分支提交（current_branch）").tag("current_branch")
                                }
                                if preview?.canCarryCurrentState == true {
                                    Text("带走当前未提交改动（current_state）").tag("current_state")
                                }
                            }
                        }
                    }

                    Section("选项") {
                        Toggle("复制当前实施计划 (plan.md)", isOn: $copyPlan)
                        Toggle("交接后关闭原任务", isOn: $closeSource)
                    }

                    Section("可选：给新任务的首条指令") {
                        TextField("留空则仅创建交接任务", text: $initialPrompt, axis: .vertical)
                            .lineLimit(2...4)
                    }

                    if let errorText {
                        Section {
                            Text(errorText).font(.footnote).foregroundStyle(PlumColors.statusDanger)
                        }
                    }
                }
            }
            .navigationTitle("交接新任务")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(isSubmitting ? "创建中…" : "创建交接任务") {
                        submit()
                    }
                    .disabled(isLoading || isSubmitting || title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
            .task {
                await loadPreview()
            }
        }
    }

    private func loadPreview() async {
        isLoading = true
        do {
            let p = try await appModel.fetchHandoffPreview(key: key)
            preview = p
            title = p.suggestedTitle
            briefMarkdown = p.briefMarkdown
        } catch {
            errorText = error.localizedDescription
        }
        isLoading = false
    }

    private func submit() {
        isSubmitting = true
        errorText = nil
        Task {
            do {
                let detail = try await appModel.createHandoff(
                    key: key,
                    title: title,
                    briefMarkdown: briefMarkdown,
                    originMode: originMode,
                    copyPlan: copyPlan,
                    closeSource: closeSource,
                    initialPrompt: initialPrompt
                )
                onCreated(detail.state.id)
                dismiss()
            } catch {
                errorText = error.localizedDescription
                isSubmitting = false
            }
        }
    }
}

/// Screen #29: Read-Only Repository / Scratch File Viewer & Controlled Sandbox Preview Status.
struct FilesAndPreviewView: View {
    @Environment(\.dismiss) private var dismiss
    let appModel: AppModel
    let key: RuntimeTaskKey
    let isGeneral: Bool

    @State private var query = ""
    @State private var repoFiles: [String] = []
    @State private var scratchFiles: [ScratchFileEntry] = []
    @State private var previewInfo: SandboxPreviewInfo? = nil
    @State private var selectedFileName: String? = nil
    @State private var fileContent: String = ""
    @State private var isLoadingFile = false

    var body: some View {
        NavigationStack {
            List {
                if !isGeneral, let preview = previewInfo {
                    Section("沙箱预览状态（只读）") {
                        HStack {
                            PlumGlyph("globe", tone: preview.state == "running" ? .good : .muted, size: 32)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(preview.state == "running" ? "预览服务运行中" : "预览未启动 (\(preview.state))")
                                    .font(.subheadline.weight(.semibold))
                                if let url = preview.url, !url.isEmpty {
                                    Text(url).font(.caption.monospaced()).foregroundStyle(PlumColors.brand)
                                } else if let cmd = preview.command, !cmd.isEmpty {
                                    Text("命令：\(cmd)").font(.caption.monospaced()).foregroundStyle(PlumColors.textMuted)
                                }
                            }
                        }
                    }
                }

                Section(isGeneral ? "临时产物文件（只读）" : "代码工作区文件（只读）") {
                    if isGeneral {
                        if scratchFiles.isEmpty {
                            Text("当前通用会话暂无生成文件").font(.footnote).foregroundStyle(PlumColors.textMuted)
                        } else {
                            ForEach(scratchFiles) { f in
                                Button {
                                    selectedFileName = f.path
                                    Task { await openScratch(path: f.path) }
                                } label: {
                                    Label(f.name ?? f.path, systemImage: "doc.text")
                                        .font(.caption.monospaced())
                                }
                            }
                        }
                    } else {
                        if repoFiles.isEmpty {
                            Text("输入文件名关键字搜索工作区文件").font(.footnote).foregroundStyle(PlumColors.textMuted)
                        } else {
                            ForEach(repoFiles, id: \.self) { path in
                                Button {
                                    selectedFileName = path
                                    Task { await openRepoFile(path: path) }
                                } label: {
                                    Text(path)
                                        .font(.caption.monospaced())
                                        .foregroundStyle(PlumColors.textPrimary)
                                }
                            }
                        }
                    }
                }
            }
            .navigationTitle("文件与预览")
            .navigationBarTitleDisplayMode(.inline)
            .searchable(text: $query, prompt: "按路径过滤文件")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
            }
            .task(id: query) {
                await refreshList()
            }
            .sheet(isPresented: Binding(
                get: { selectedFileName != nil },
                set: { if !$0 { selectedFileName = nil } }
            )) {
                NavigationStack {
                    ScrollView([.vertical, .horizontal]) {
                        if isLoadingFile {
                            ProgressView("读取只读文件内容…").padding(32)
                        } else {
                            Text(fileContent)
                                .font(.system(.caption, design: .monospaced))
                                .textSelection(.enabled)
                                .padding()
                        }
                    }
                    .navigationTitle(selectedFileName.map { ($0 as NSString).lastPathComponent } ?? "文件预览")
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button("关闭") { selectedFileName = nil }
                        }
                    }
                }
            }
        }
    }

    private func refreshList() async {
        if isGeneral {
            scratchFiles = (try? await appModel.fetchScratchFiles(key: key)) ?? []
        } else {
            async let filesReq = try? appModel.fetchTaskFiles(key: key, query: query)
            async let prevReq = try? appModel.fetchPreviewStatus(key: key)
            let (files, prev) = await (filesReq, prevReq)
            repoFiles = files ?? []
            previewInfo = prev
        }
    }

    private func openRepoFile(path: String) async {
        isLoadingFile = true
        let res = try? await appModel.fetchRepoFile(key: key, path: path)
        if res?.isBinary == true {
            fileContent = "二进制文件不支持纯文本预览。"
        } else {
            fileContent = res?.content ?? "无法读取文件内容"
        }
        isLoadingFile = false
    }

    private func openScratch(path: String) async {
        isLoadingFile = true
        let res = try? await appModel.fetchScratchFileContent(key: key, path: path)
        fileContent = res?.content ?? "无法读取临时文件"
        isLoadingFile = false
    }
}

/// Screen #30: Explicit Terminal Security Boundary Explanation.
struct TerminalBoundaryView: View {
    @Environment(\.dismiss) private var dismiss
    var presentedAsSheet: Bool = false

    var body: some View {
        if presentedAsSheet {
            NavigationStack {
                content
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button("关闭") { dismiss() }
                        }
                    }
            }
        } else {
            content
        }
    }

    private var content: some View {
        ScrollView {
            VStack(spacing: 16) {
                PlumCard {
                    VStack(spacing: 14) {
                        PlumGlyph("terminal.fill", tone: .muted, size: 52)
                        Text("交互式终端保留在电脑端")
                            .font(.title3.bold())
                            .foregroundStyle(PlumColors.textPrimary)
                        Text("为降低移动设备丢失或误触带来的主机提权风险，Mangosteen 服务端在协议层硬性禁止移动端访问 `/ws/terminal`、MCP 管理与宿主机文件系统浏览。")
                            .font(.subheadline)
                            .foregroundStyle(PlumColors.textMuted)
                            .multilineTextAlignment(.center)
                    }
                    .padding(20)
                }

                PlumCard {
                    VStack(alignment: .leading, spacing: 12) {
                        Text("你在 iPhone 上可以安全完成：")
                            .font(.subheadline.weight(.semibold))
                        bullet("审阅方案、代码 Diff、检查日志与异构模型审查报告")
                        bullet("通过对话、排队、插队与 `/ask` 专家会诊指导 Agent 执行命令")
                        bullet("在 Face ID 保护下审批敏感操作与确认 PR / 分支交付")
                        bullet("只读浏览项目工作区文件与受控沙箱预览状态")
                    }
                    .padding(18)
                }
            }
            .padding()
        }
        .background(PlumColors.canvas.ignoresSafeArea())
        .navigationTitle("安全权限边界")
        .navigationBarTitleDisplayMode(.inline)
    }

    private func bullet(_ text: String) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: "checkmark.circle.fill")
                .font(.caption)
                .foregroundStyle(PlumColors.statusGood)
                .padding(.top, 2)
            Text(text).font(.footnote).foregroundStyle(PlumColors.textPrimary)
        }
    }
}
