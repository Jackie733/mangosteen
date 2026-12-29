import MangosteenDesignSystem
import MangosteenProtocol
import PhotosUI
import SwiftUI
import UIKit

/// Screen #04: Prompt-first Create Task sheet with Auto/Plan toggle, photo attachments,
/// runtime/project/branch/model pickers, and failure-safe local draft fallback.
struct CreateTaskView: View {
    struct LocalImageAttachment: Identifiable {
        let id = UUID()
        let name: String
        let data: Data
        let preview: UIImage
    }

    @Environment(\.dismiss) private var dismiss
    let appModel: AppModel
    var onCreated: ((RuntimeTaskKey, String, Bool) -> Void)?

    @State private var promptText: String
    @State private var titleText: String = ""
    @State private var mode: String = "auto"
    @State private var selectedRuntimeId: String
    @State private var selectedProjectId: String
    @State private var branchMode: String = "spawn"
    @State private var selectedBaseBranch: String = ""
    @State private var branches: ProjectBranchesResponse?
    @State private var selectedHarnessId: String = ""
    @State private var selectedModelId: String = ""

    @State private var pickedPhotoItems: [PhotosPickerItem] = []
    @State private var attachments: [LocalImageAttachment] = []
    @State private var isSubmitting = false
    @State private var errorText: String?
    @FocusState private var promptFocused: Bool

    init(
        appModel: AppModel,
        initialPrompt: String = "",
        initialRuntimeId: String? = nil,
        initialProjectId: String? = nil,
        onCreated: ((RuntimeTaskKey, String, Bool) -> Void)? = nil
    ) {
        self.appModel = appModel
        self.onCreated = onCreated
        self._promptText = State(initialValue: initialPrompt)
        let defaultRid = initialRuntimeId
            ?? appModel.pairedRuntimes.first(where: { appModel.isRuntimeOnline($0.runtimeId) })?.runtimeId
            ?? appModel.pairedRuntimes.first?.runtimeId
            ?? ""
        self._selectedRuntimeId = State(initialValue: defaultRid)
        let defaultPid: String = {
            if let initialProjectId, !initialProjectId.isEmpty { return initialProjectId }
            if let firstProj = appModel.snapshotsByRuntime[defaultRid]?.projects.first?.id {
                return firstProj
            }
            return "__general__"
        }()
        self._selectedProjectId = State(initialValue: defaultPid)
    }

    private var currentSnapshot: MobileSnapshotResponse? {
        appModel.snapshotsByRuntime[selectedRuntimeId]
    }

    private var availableHarnesses: [HarnessInfo] {
        (currentSnapshot?.harnesses ?? []).filter { $0.available != false }
    }

    private var isGeneralSelected: Bool {
        selectedProjectId == "__general__"
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 16) {
                    // 1. Prompt-first input area
                    PlumCard {
                        VStack(alignment: .leading, spacing: 10) {
                            HStack {
                                Text("你想让 Agent 做什么？")
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(PlumColors.textPrimary)
                                Spacer()
                                PhotosPicker(
                                    selection: $pickedPhotoItems,
                                    maxSelectionCount: 6,
                                    matching: .images
                                ) {
                                    Label("添加截图", systemImage: "photo.badge.plus")
                                        .font(.caption.weight(.semibold))
                                        .foregroundStyle(PlumColors.brand)
                                }
                            }

                            TextEditor(text: $promptText)
                                .focused($promptFocused)
                                .frame(minHeight: 130)
                                .scrollContentBackground(.hidden)
                                .padding(10)
                                .background(PlumColors.sunken)
                                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))

                            if !attachments.isEmpty {
                                ScrollView(.horizontal, showsIndicators: false) {
                                    HStack(spacing: 10) {
                                        ForEach(attachments) { item in
                                            ZStack(alignment: .topTrailing) {
                                                Image(uiImage: item.preview)
                                                    .resizable()
                                                    .scaledToFill()
                                                    .frame(width: 68, height: 68)
                                                    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                                                Button {
                                                    attachments.removeAll { $0.id == item.id }
                                                } label: {
                                                    Image(systemName: "xmark.circle.fill")
                                                        .font(.caption)
                                                        .foregroundStyle(.white, PlumColors.statusDanger)
                                                }
                                                .offset(x: 4, y: -4)
                                            }
                                        }
                                    }
                                    .padding(.top, 4)
                                }
                            }

                            TextField("可选：自定义任务标题（留空将自动总结）", text: $titleText)
                                .font(.footnote)
                                .padding(10)
                                .background(PlumColors.sunken)
                                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                        }
                        .padding(16)
                    }

                    // 2. Mode Switcher (Auto vs Plan)
                    PlumCard {
                        VStack(alignment: .leading, spacing: 10) {
                            Text("执行模式")
                                .font(.footnote.weight(.semibold))
                                .foregroundStyle(PlumColors.textMuted)
                            Picker("模式", selection: $mode) {
                                Text("Auto 自动执行").tag("auto")
                                Text("Plan 先写方案").tag("plan")
                            }
                            .pickerStyle(.segmented)
                            Text(mode == "plan"
                                 ? "只读调研代码库并输出可审阅的实施计划，不会修改文件。"
                                 : "自动在独立 Git Worktree 中编写代码并运行检查。")
                                .font(.caption)
                                .foregroundStyle(PlumColors.textMuted)
                        }
                        .padding(16)
                    }

                    // 3. Target Device, Project, Branch & Optional Model Override
                    PlumCard {
                        VStack(spacing: 12) {
                            HStack {
                                Label("开发设备", systemImage: "desktopcomputer")
                                    .font(.subheadline)
                                Spacer()
                                Picker("设备", selection: $selectedRuntimeId) {
                                    ForEach(appModel.pairedRuntimes) { rt in
                                        Text(rt.displayName).tag(rt.runtimeId)
                                    }
                                }
                                .labelsHidden()
                            }

                            Divider()

                            HStack {
                                Label("目标项目", systemImage: "folder")
                                    .font(.subheadline)
                                Spacer()
                                Picker("项目", selection: $selectedProjectId) {
                                    Text("通用对话").tag("__general__")
                                    ForEach(currentSnapshot?.projects ?? [], id: \.id) { proj in
                                        Text(proj.name).tag(proj.id)
                                    }
                                }
                                .labelsHidden()
                            }

                            if !isGeneralSelected {
                                Divider()
                                HStack {
                                    Label("工作区模式", systemImage: "arrow.triangle.branch")
                                        .font(.subheadline)
                                    Spacer()
                                    Picker("分支模式", selection: $branchMode) {
                                        Text("新建隔离 Worktree").tag("spawn")
                                        Text("在主目录执行").tag("main_dir")
                                    }
                                    .labelsHidden()
                                }

                                if branchMode == "spawn", let localBranches = branches?.local, !localBranches.isEmpty {
                                    Divider()
                                    HStack {
                                        Label("基准分支", systemImage: "tuningfork")
                                            .font(.subheadline)
                                        Spacer()
                                        Picker("基准分支", selection: $selectedBaseBranch) {
                                            Text("默认分支").tag("")
                                            ForEach(localBranches) { br in
                                                Text(br.name).tag(br.name)
                                            }
                                        }
                                        .labelsHidden()
                                    }
                                }
                            }

                            if !availableHarnesses.isEmpty {
                                Divider()
                                HStack {
                                    Label("执行模型", systemImage: "cpu")
                                        .font(.subheadline)
                                    Spacer()
                                    Picker("引擎", selection: $selectedHarnessId) {
                                        Text("项目默认").tag("")
                                        ForEach(availableHarnesses) { h in
                                            Text(h.name ?? h.id).tag(h.id)
                                        }
                                    }
                                    .labelsHidden()
                                }

                                if !selectedHarnessId.isEmpty,
                                   let models = availableHarnesses.first(where: { $0.id == selectedHarnessId })?.models,
                                   !models.isEmpty {
                                    HStack {
                                        Text("模型版本").font(.caption).foregroundStyle(PlumColors.textMuted)
                                        Spacer()
                                        Picker("模型", selection: $selectedModelId) {
                                            ForEach(models) { m in
                                                Text(m.label ?? m.model).tag(m.model)
                                            }
                                        }
                                        .labelsHidden()
                                    }
                                }
                            }
                        }
                        .padding(16)
                    }

                    if !appModel.isRuntimeOnline(selectedRuntimeId) && !selectedRuntimeId.isEmpty {
                        HStack(spacing: 8) {
                            Image(systemName: "wifi.slash").foregroundStyle(PlumColors.statusWarning)
                            Text("所选设备当前离线。你可以将输入存为待确认草稿，上线后再手动发送。")
                                .font(.caption)
                                .foregroundStyle(PlumColors.statusWarning)
                        }
                        .padding(12)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(PlumColors.statusWarningSoft)
                        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                    }

                    if let errorText {
                        Text(errorText)
                            .font(.footnote)
                            .foregroundStyle(PlumColors.statusDanger)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }

                    if appModel.isRuntimeOnline(selectedRuntimeId) {
                        PlumPrimaryButton(
                            isSubmitting ? "正在创建并派发任务…" : "发起任务",
                            systemImage: "paperplane.fill",
                            isLoading: isSubmitting
                        ) {
                            submitTask()
                        }
                        .disabled(isSubmitting || promptText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    } else {
                        PlumPrimaryButton("保存为本地待确认草稿", systemImage: "square.and.pencil") {
                            appModel.saveQuickDraft(promptText)
                            dismiss()
                        }
                        .disabled(promptText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                }
                .padding()
            }
            .background(PlumColors.canvas.ignoresSafeArea())
            .navigationTitle("新建任务")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }
                }
            }
            .onAppear {
                promptFocused = true
            }
            .onChange(of: selectedRuntimeId) { _, nextRid in
                let projects = appModel.snapshotsByRuntime[nextRid]?.projects ?? []
                if !projects.contains(where: { $0.id == selectedProjectId }) && selectedProjectId != "__general__" {
                    selectedProjectId = projects.first?.id ?? "__general__"
                }
                selectedHarnessId = ""
                selectedModelId = ""
            }
            .onChange(of: selectedHarnessId) { _, nextHarness in
                selectedModelId = availableHarnesses.first(where: { $0.id == nextHarness })?.models?.first?.model ?? ""
            }
            .onChange(of: pickedPhotoItems) { _, items in
                Task { await loadPickedPhotos(items) }
            }
            .task(id: "\(selectedRuntimeId)-\(selectedProjectId)") {
                await loadBranchesIfNeeded()
            }
        }
    }

    private func loadBranchesIfNeeded() async {
        guard !isGeneralSelected, !selectedRuntimeId.isEmpty, appModel.isRuntimeOnline(selectedRuntimeId) else {
            branches = nil
            return
        }
        branches = try? await appModel.fetchBranches(runtimeId: selectedRuntimeId, projectId: selectedProjectId)
    }

    private func loadPickedPhotos(_ items: [PhotosPickerItem]) async {
        var loaded: [LocalImageAttachment] = []
        for (idx, item) in items.enumerated() {
            if let rawData = try? await item.loadTransferable(type: Data.self),
               let img = UIImage(data: rawData),
               let jpeg = img.jpegData(compressionQuality: 0.78) {
                loaded.append(LocalImageAttachment(name: "photo-\(idx + 1).jpg", data: jpeg, preview: img))
            }
        }
        attachments = loaded
    }

    private func submitTask() {
        let prompt = promptText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !prompt.isEmpty else { return }
        isSubmitting = true
        errorText = nil

        Task {
            do {
                var stagedIds: [String] = []
                if !attachments.isEmpty {
                    let uploaded = try await appModel.uploadAttachments(
                        runtimeId: selectedRuntimeId,
                        files: attachments.map { ($0.name, $0.data) }
                    )
                    stagedIds = uploaded.map(\.id)
                }

                let override: ModelTarget? = (!selectedHarnessId.isEmpty && !selectedModelId.isEmpty)
                    ? ModelTarget(harness: selectedHarnessId, model: selectedModelId)
                    : nil

                let detail = try await appModel.createTask(
                    runtimeId: selectedRuntimeId,
                    projectId: selectedProjectId,
                    initialPrompt: prompt,
                    title: titleText.trimmingCharacters(in: .whitespacesAndNewlines),
                    mode: mode,
                    branchMode: isGeneralSelected ? "main_dir" : branchMode,
                    baseBranch: selectedBaseBranch.isEmpty ? nil : selectedBaseBranch,
                    stagedAttachmentIds: stagedIds,
                    runnerOverride: override
                )

                let key = RuntimeTaskKey(runtimeId: selectedRuntimeId, projectId: selectedProjectId, taskId: detail.state.id)
                let pName = appModel.projectName(runtimeId: selectedRuntimeId, projectId: selectedProjectId)
                dismiss()
                onCreated?(key, pName, isGeneralSelected)
            } catch {
                // Never lose user text on failure! Save as recoverable draft.
                appModel.saveQuickDraft(prompt)
                errorText = "\(error.localizedDescription)（内容已自动保存在本机草稿箱，未丢失）"
                isSubmitting = false
            }
        }
    }
}
