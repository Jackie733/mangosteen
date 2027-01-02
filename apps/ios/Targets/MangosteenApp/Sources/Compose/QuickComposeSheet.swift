import MangosteenDesignSystem
import MangosteenProtocol
import PhotosUI
import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// Compact bottom floating Composer for initiating a new conversation from HomeView.
///
/// Mirrors Antigravity iOS Composer minimalism: compact floating card docked directly above the
/// keyboard, pure `+` attachment menu (photos & files only), single `[VendorLogo Model Effort]` pill
/// pushing into the 2-level Antigravity model/effort sheet, plus live `/` and `@` floating popovers.
struct QuickComposeSheet: View {
    @Environment(\.dismiss) private var dismiss
    let store: WorkspaceStore
    let autoStartVoice: Bool
    var onCreated: ((RuntimeTaskKey, String, Bool) -> Void)?
    var onDismiss: (() -> Void)?

    @State private var promptText: String
    @State private var selectedRuntimeId: String
    @State private var selectedProjectId: String
    @State private var branchMode: String = "spawn"
    @State private var selectedBaseBranch: String = ""
    @State private var branches: ProjectBranchesResponse? = nil
    @State private var selectedModel: ModelTarget? = nil

    @State private var showPhotoPicker = false
    @State private var showFileImporter = false
    @State private var showModelPicker = false
    @State private var pickedItems: [PhotosPickerItem] = []
    @State private var attachments: [ComposerAttachment] = []
    @State private var isSubmitting = false
    @State private var errorText: String? = nil

    // Live `/` and `@` autocomplete state
    @State private var cachedProjectFiles: [String] = []
    @State private var fileSuggestions: [String] = []
    @State private var isLoadingFiles = false
    @State private var fileLookupTask: Task<Void, Never>? = nil

    @State private var dictation = SpeechDictationController()
    @FocusState private var promptFocused: Bool

    init(
        store: WorkspaceStore,
        initialPrompt: String = "",
        initialRuntimeId: String? = nil,
        initialProjectId: String? = nil,
        autoStartVoice: Bool = false,
        onCreated: ((RuntimeTaskKey, String, Bool) -> Void)? = nil,
        onDismiss: (() -> Void)? = nil
    ) {
        self.store = store
        self.autoStartVoice = autoStartVoice
        self.onCreated = onCreated
        self.onDismiss = onDismiss
        self._promptText = State(initialValue: initialPrompt)

        let defaultRid = initialRuntimeId
            ?? store.sessions.pairedRuntimes.first(where: { store.sessions.isOnline($0.runtimeId) })?.runtimeId
            ?? store.sessions.pairedRuntimes.first?.runtimeId
            ?? ""
        self._selectedRuntimeId = State(initialValue: defaultRid)

        let defaultPid: String = {
            if let initialProjectId, !initialProjectId.isEmpty { return initialProjectId }
            if let firstProj = store.snapshotsByRuntime[defaultRid]?.projects.first?.id {
                return firstProj
            }
            return "__general__"
        }()
        self._selectedProjectId = State(initialValue: defaultPid)
    }

    private var currentSnapshot: MobileSnapshotResponse? {
        store.snapshotsByRuntime[selectedRuntimeId]
    }

    private var isOnline: Bool {
        store.sessions.isOnline(selectedRuntimeId)
    }

    private var isGeneralSelected: Bool {
        selectedProjectId == "__general__"
    }

    private var availableHarnesses: [HarnessInfo] {
        (currentSnapshot?.harnesses ?? []).filter { $0.available != false }
    }

    private var selectedRuntimeName: String {
        store.sessions.runtime(for: selectedRuntimeId)?.displayName ?? "选择设备"
    }

    private var selectedProjectName: String {
        store.projectName(runtimeId: selectedRuntimeId, projectId: selectedProjectId)
    }

    /// Reference task ID in the selected project used to query workspace files for `@` mentions.
    private var fileLookupTaskKey: RuntimeTaskKey? {
        guard !isGeneralSelected, !selectedRuntimeId.isEmpty else { return nil }
        guard let proj = currentSnapshot?.projects.first(where: { $0.id == selectedProjectId }),
              let firstTaskId = proj.openTasks?.first?.id else {
            return nil
        }
        return RuntimeTaskKey(runtimeId: selectedRuntimeId, projectId: selectedProjectId, taskId: firstTaskId)
    }

    private var activeSlashFilter: String? {
        ComposerTriggerParser.slashFilter(in: promptText)
    }

    private var activeAtMentionQuery: String? {
        ComposerTriggerParser.atMentionQuery(in: promptText)
    }

    private var displayedFileSuggestions: [String] {
        guard let q = activeAtMentionQuery else { return [] }
        if !fileSuggestions.isEmpty { return fileSuggestions }
        if q.isEmpty { return cachedProjectFiles }
        return cachedProjectFiles.filter { $0.localizedCaseInsensitiveContains(q) }
    }

    var body: some View {
        VStack(spacing: 8) {
            if let slashFilter = activeSlashFilter {
                ComposerSlashPopover(commands: ComposerSlashCommand.quickComposeCommands, filter: slashFilter) { item in
                    promptText = "\(item.command) "
                }
                .padding(.horizontal, 12)
            } else if activeAtMentionQuery != nil {
                ComposerFileMentionPopover(
                    files: displayedFileSuggestions,
                    isLoading: isLoadingFiles,
                    emptyMessage: isGeneralSelected
                        ? "通用对话暂不支持引用代码文件"
                        : (fileLookupTaskKey == nil ? "该项目暂无工作区文件索引，发起对话后可使用 @" : "未找到匹配的项目文件")
                ) { path in
                    promptText = ComposerTriggerParser.replaceAtMention(in: promptText, with: path)
                    fileSuggestions = []
                }
                .padding(.horizontal, 12)
            }

            VStack(alignment: .leading, spacing: 8) {
                targetHeaderRow

                if !isOnline && !selectedRuntimeId.isEmpty {
                    HStack(spacing: 6) {
                        Image(systemName: "wifi.slash").font(.caption2)
                        Text("所选电脑当前离线，发送后将暂存本机草稿箱")
                            .font(.caption2)
                        Spacer()
                    }
                    .foregroundStyle(PlumColors.warning.text)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                    .background(PlumColors.warning.soft, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                }

                if dictation.isRecording {
                    HStack(spacing: 8) {
                        Image(systemName: "waveform")
                            .symbolEffect(.variableColor.iterative)
                            .foregroundStyle(PlumColors.brand)
                        PlumShimmerLabel("正在聆听语音输入…")
                            .font(.caption.weight(.medium))
                        Spacer()
                        Button("完成") {
                            dictation.stop()
                        }
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(PlumColors.brand)
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 7)
                    .background(PlumColors.brandSoft, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                }

                if let err = errorText ?? dictation.errorMessage {
                    Text(err)
                        .font(.caption)
                        .foregroundStyle(PlumColors.danger.text)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 4)
                }

                compactComposerCard
            }
            .padding(.horizontal, 12)
            .padding(.bottom, 8)
        }
        .onAppear {
            if autoStartVoice {
                dictation.toggle(currentText: promptText) { updated in
                    promptText = updated
                }
            } else {
                promptFocused = true
            }
        }
        .onDisappear {
            dictation.stop()
        }
        .onChange(of: selectedRuntimeId) { _, nextRid in
            let projects = store.snapshotsByRuntime[nextRid]?.projects ?? []
            if !projects.contains(where: { $0.id == selectedProjectId }) && selectedProjectId != "__general__" {
                selectedProjectId = projects.first?.id ?? "__general__"
            }
            selectedModel = nil
            cachedProjectFiles = []
            fileSuggestions = []
        }
        .onChange(of: promptText) { _, _ in
            scheduleFileAutocompleteIfNeeded()
        }
        .onChange(of: pickedItems) { _, items in
            guard !items.isEmpty else { return }
            Task { await loadPickedPhotos(items) }
        }
        .task(id: "\(selectedRuntimeId)-\(selectedProjectId)") {
            await loadBranchesAndPreloadFiles()
        }
        .photosPicker(isPresented: $showPhotoPicker, selection: $pickedItems, maxSelectionCount: 6, matching: .images)
        .fileImporter(isPresented: $showFileImporter, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
            handleImportedFiles(result)
        }
        .sheet(isPresented: $showModelPicker) {
            ModelEffortPickerSheet(
                harnesses: availableHarnesses,
                selection: $selectedModel
            )
            .presentationDetents([.large])
            .presentationDragIndicator(.visible)
            .presentationCornerRadius(28)
        }
    }

    // MARK: - Floating Project & Worktree Pills (Directly Above Composer)

    private var targetHeaderRow: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                if store.sessions.pairedRuntimes.count > 1 {
                    Menu {
                        ForEach(store.sessions.pairedRuntimes) { rt in
                            Button {
                                PlumHaptics.selection()
                                selectedRuntimeId = rt.runtimeId
                            } label: {
                                Label(
                                    rt.displayName,
                                    systemImage: selectedRuntimeId == rt.runtimeId ? "checkmark" : "desktopcomputer"
                                )
                            }
                        }
                    } label: {
                        targetPill(
                            icon: "desktopcomputer",
                            text: selectedRuntimeName,
                            dotColor: isOnline ? PlumColors.success.raw : PlumColors.warning.raw
                        )
                    }
                    .buttonStyle(.plain)
                }

                Menu {
                    Button {
                        PlumHaptics.selection()
                        selectedProjectId = "__general__"
                    } label: {
                        Label("通用对话", systemImage: selectedProjectId == "__general__" ? "checkmark" : "bubble.left.and.bubble.right")
                    }
                    if let projects = currentSnapshot?.projects, !projects.isEmpty {
                        Divider()
                        ForEach(projects, id: \.id) { proj in
                            Button {
                                PlumHaptics.selection()
                                selectedProjectId = proj.id
                            } label: {
                                Label(proj.name, systemImage: selectedProjectId == proj.id ? "checkmark" : "folder")
                            }
                        }
                    }
                } label: {
                    targetPill(
                        icon: isGeneralSelected ? "bubble.left.and.bubble.right" : "folder",
                        text: selectedProjectName,
                        dotColor: nil
                    )
                }
                .buttonStyle(.plain)

                if !isGeneralSelected {
                    Menu {
                        Section("工作区模式") {
                            Button {
                                PlumHaptics.selection()
                                branchMode = "spawn"
                            } label: {
                                Label("独立工作区", systemImage: branchMode == "spawn" ? "checkmark" : "arrow.triangle.branch")
                            }
                            Button {
                                PlumHaptics.selection()
                                branchMode = "main_dir"
                            } label: {
                                Label("主目录直跑", systemImage: branchMode == "main_dir" ? "checkmark" : "folder.badge.gearshape")
                            }
                        }

                        if branchMode == "spawn", let localBranches = branches?.local, !localBranches.isEmpty {
                            Section("基准分支") {
                                Button {
                                    selectedBaseBranch = ""
                                } label: {
                                    Label("默认主分支", systemImage: selectedBaseBranch.isEmpty ? "checkmark" : "tuningfork")
                                }
                                ForEach(localBranches) { br in
                                    Button {
                                        selectedBaseBranch = br.name
                                    } label: {
                                        Label(br.name, systemImage: selectedBaseBranch == br.name ? "checkmark" : "arrow.branch")
                                    }
                                }
                            }
                        }
                    } label: {
                        let label = branchMode == "main_dir"
                            ? "主目录直跑"
                            : (selectedBaseBranch.isEmpty ? "独立工作区" : "基于 \(selectedBaseBranch)")
                        targetPill(icon: "arrow.triangle.branch", text: label, dotColor: nil)
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }

    private func targetPill(icon: String, text: String, dotColor: Color?) -> some View {
        HStack(spacing: 5) {
            if let dotColor {
                Circle().fill(dotColor).frame(width: 6, height: 6)
            } else {
                Image(systemName: icon)
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(PlumColors.textSecondary)
            }
            Text(text)
                .font(.caption.weight(.medium))
                .foregroundStyle(PlumColors.textPrimary)
                .lineLimit(1)
            Image(systemName: "chevron.down")
                .font(.system(size: 9, weight: .semibold))
                .foregroundStyle(PlumColors.textTertiary)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 7)
        .background(PlumColors.surfaceFloating, in: Capsule())
        .overlay(Capsule().strokeBorder(PlumColors.hairline, lineWidth: 0.75))
    }

    // MARK: - Antigravity-Style Minimal Composer Card

    private var compactComposerCard: some View {
        let hasText = !promptText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let canSend = (hasText || !attachments.isEmpty) && !isSubmitting

        return VStack(alignment: .leading, spacing: 10) {
            if !attachments.isEmpty {
                ComposerAttachmentsStrip(attachments: attachments) { id in
                    attachments.removeAll { $0.id == id }
                }
            }

            TextField(
                "开始新对话，输入 / 或 @…",
                text: $promptText,
                axis: .vertical
            )
            .focused($promptFocused)
            .font(.body)
            .foregroundStyle(PlumColors.textPrimary)
            .lineSpacing(3)
            .lineLimit(2...6)
            .padding(.horizontal, 2)

            HStack(spacing: 8) {
                ComposerAttachmentMenuButton(
                    onPickPhotos: { showPhotoPicker = true },
                    onPickFiles: { showFileImporter = true }
                )

                if !availableHarnesses.isEmpty {
                    AntigravityModelPill(
                        harnesses: availableHarnesses,
                        selection: selectedModel
                    ) {
                        showModelPicker = true
                    }
                }

                Spacer(minLength: 4)

                Button {
                    dictation.toggle(currentText: promptText) { updated in
                        promptText = updated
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

                if isOnline {
                    Button {
                        submitTask()
                    } label: {
                        Group {
                            if isSubmitting {
                                ProgressView()
                                    .tint(PlumColors.primaryForeground)
                                    .scaleEffect(0.75)
                            } else {
                                Image(systemName: "arrow.up")
                                    .font(.subheadline.weight(.bold))
                            }
                        }
                        .foregroundStyle(canSend ? PlumColors.primaryForeground : PlumColors.textTertiary)
                        .frame(width: 34, height: 34)
                        .background(canSend ? PlumColors.primary : PlumColors.neutralAccent, in: Circle())
                    }
                    .buttonStyle(.plain)
                    .disabled(!canSend)
                } else {
                    Button {
                        dictation.stop()
                        store.saveQuickDraft(promptText)
                        PlumHaptics.success()
                        store.showBanner("已存入本机待确认草稿", isError: false)
                        closeComposer()
                    } label: {
                        Image(systemName: "tray.and.arrow.down.fill")
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(canSend ? PlumColors.primaryForeground : PlumColors.textTertiary)
                            .frame(width: 34, height: 34)
                            .background(canSend ? PlumColors.primary : PlumColors.neutralAccent, in: Circle())
                    }
                    .buttonStyle(.plain)
                    .disabled(!canSend)
                }
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .background(PlumColors.surfaceFloating, in: RoundedRectangle(cornerRadius: 26, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 26, style: .continuous)
                .strokeBorder(PlumColors.hairline, lineWidth: 0.75)
        )
        .shadow(color: .black.opacity(0.22), radius: 16, y: 4)
    }

    // MARK: - Actions

    private func closeComposer() {
        promptFocused = false
        if let onDismiss {
            onDismiss()
        } else {
            dismiss()
        }
    }

    private func loadBranchesAndPreloadFiles() async {
        cachedProjectFiles = []
        fileSuggestions = []
        guard !isGeneralSelected, !selectedRuntimeId.isEmpty, isOnline else {
            branches = nil
            return
        }
        branches = try? await store.fetchBranches(runtimeId: selectedRuntimeId, projectId: selectedProjectId)
        if let lookupKey = fileLookupTaskKey {
            if let files = try? await store.fetchTaskFiles(key: lookupKey, query: "") {
                cachedProjectFiles = files
            }
        }
    }

    private func scheduleFileAutocompleteIfNeeded() {
        fileLookupTask?.cancel()
        guard let query = activeAtMentionQuery, let lookupKey = fileLookupTaskKey, isOnline else {
            fileSuggestions = []
            isLoadingFiles = false
            return
        }
        isLoadingFiles = true
        fileLookupTask = Task {
            try? await Task.sleep(for: .milliseconds(80))
            guard !Task.isCancelled else { return }
            let found = (try? await store.fetchTaskFiles(key: lookupKey, query: query)) ?? []
            guard !Task.isCancelled else { return }
            fileSuggestions = found
            if query.isEmpty && !found.isEmpty {
                cachedProjectFiles = found
            }
            isLoadingFiles = false
        }
    }

    private func loadPickedPhotos(_ items: [PhotosPickerItem]) async {
        let baseIdx = attachments.count
        for (idx, item) in items.enumerated() {
            if let att = await ComposerAttachment.fromPhotoItem(item, index: baseIdx + idx) {
                attachments.append(att)
            }
        }
        pickedItems = []
    }

    private func handleImportedFiles(_ result: Result<[URL], Error>) {
        switch result {
        case .success(let urls):
            for url in urls {
                do {
                    let att = try ComposerAttachment.fromSecurityScopedURL(url)
                    attachments.append(att)
                } catch {
                    PlumHaptics.error()
                    errorText = error.localizedDescription
                }
            }
        case .failure(let err):
            PlumHaptics.error()
            errorText = "读取文件失败：\(err.localizedDescription)"
        }
    }

    private func submitTask() {
        var prompt = promptText.trimmingCharacters(in: .whitespacesAndNewlines)
        if prompt.isEmpty && !attachments.isEmpty {
            prompt = "请查看附件内容。"
        }
        guard !prompt.isEmpty else { return }
        dictation.stop()
        promptFocused = false
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
        isSubmitting = true
        errorText = nil
        PlumHaptics.soft()

        Task {
            do {
                var stagedIds: [String] = []
                if !attachments.isEmpty {
                    let uploaded = try await store.uploadAttachments(
                        runtimeId: selectedRuntimeId,
                        files: attachments.map { ($0.name, $0.data) }
                    )
                    stagedIds = uploaded.map(\.id)
                }

                let detail = try await store.createTask(
                    runtimeId: selectedRuntimeId,
                    projectId: selectedProjectId,
                    initialPrompt: prompt,
                    mode: "auto",
                    branchMode: isGeneralSelected ? "main_dir" : branchMode,
                    baseBranch: selectedBaseBranch.isEmpty ? nil : selectedBaseBranch,
                    stagedAttachmentIds: stagedIds,
                    runnerOverride: selectedModel
                )

                let key = RuntimeTaskKey(runtimeId: selectedRuntimeId, projectId: selectedProjectId, taskId: detail.state.id)
                let pName = store.projectName(runtimeId: selectedRuntimeId, projectId: selectedProjectId)
                if let onCreated {
                    onCreated(key, pName, isGeneralSelected)
                } else {
                    closeComposer()
                }
            } catch {
                store.saveQuickDraft(prompt)
                PlumHaptics.error()
                errorText = "\(error.localizedDescription)（内容已自动保存在本机草稿箱）"
                isSubmitting = false
            }
        }
    }
}
