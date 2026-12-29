import MangosteenDesignSystem
import MangosteenProtocol
import MangosteenTransport
import SwiftUI

/// Screen #02: Projects tab grouped by paired runtime + global search + General Workspace (#27) entry.
struct ProjectsTabView: View {
    let appModel: AppModel
    @State private var searchText = ""

    private var trimmedQuery: String {
        searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    var body: some View {
        ScrollView {
            LazyVStack(spacing: 16) {
                if appModel.pairedRuntimes.isEmpty {
                    PlumEmptyState(
                        icon: "folder.badge.questionmark",
                        title: "尚未连接开发设备",
                        subtitle: "配对你的 Ubuntu、WSL 或 macOS 主机后，这里会按设备展示所有授权项目与通用对话。",
                        actionTitle: "配对设备"
                    ) {
                        appModel.showPairingSheet = true
                    }
                } else {
                    ForEach(appModel.pairedRuntimes) { rt in
                        runtimeProjectsSection(rt)
                    }
                }
            }
            .padding()
        }
        .background(PlumColors.canvas.ignoresSafeArea())
        .navigationTitle("项目")
        .searchable(text: $searchText, prompt: "搜索项目、任务或设备")
        .refreshable {
            await appModel.refreshAllOnlineSnapshots()
        }
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Button {
                    appModel.createTaskPrefillPrompt = ""
                    appModel.createTaskPrefillRuntimeId = nil
                    appModel.createTaskPrefillProjectId = nil
                    appModel.showCreateTaskSheet = true
                } label: {
                    Image(systemName: "plus.circle.fill")
                        .foregroundStyle(PlumColors.brand)
                }
                .disabled(appModel.pairedRuntimes.isEmpty)
            }
        }
    }

    @ViewBuilder
    private func runtimeProjectsSection(_ rt: PairedRuntimeRecord) -> some View {
        let snap = appModel.snapshotsByRuntime[rt.runtimeId]
        let state = appModel.connectionStates[rt.runtimeId] ?? .offline(reason: nil)
        let filteredProjects = (snap?.projects ?? []).filter { proj in
            if trimmedQuery.isEmpty { return true }
            if proj.name.lowercased().contains(trimmedQuery) { return true }
            if rt.displayName.lowercased().contains(trimmedQuery) { return true }
            return (proj.openTasks ?? []).contains { $0.title.lowercased().contains(trimmedQuery) }
        }
        let showGeneral: Bool = {
            guard snap?.generalWorkspace != nil else { return false }
            if trimmedQuery.isEmpty { return true }
            return "通用对话".contains(trimmedQuery)
                || rt.displayName.lowercased().contains(trimmedQuery)
                || (snap?.generalWorkspace?.openTasks ?? []).contains { $0.title.lowercased().contains(trimmedQuery) }
        }()

        if trimmedQuery.isEmpty || !filteredProjects.isEmpty || showGeneral {
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Text(rt.displayName)
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(PlumColors.textMuted)
                    Spacer()
                    runtimeBadge(state)
                }
                .padding(.horizontal, 4)

                PlumCard {
                    VStack(spacing: 0) {
                        if showGeneral, let general = snap?.generalWorkspace {
                            NavigationLink(value: AppRoute.projectTasks(
                                runtimeId: rt.runtimeId,
                                projectId: "__general__",
                                projectName: "通用对话",
                                isGeneral: true
                            )) {
                                projectRow(
                                    icon: "bubble.left.and.bubble.right.fill",
                                    tone: .brand,
                                    name: "通用对话",
                                    subtitle: "独立工作区 · 可随时转入代码项目",
                                    openCount: general.openCount,
                                    attentionCount: general.attentionCount,
                                    runningCount: general.runningCount
                                )
                            }
                            .buttonStyle(.plain)
                            if !filteredProjects.isEmpty {
                                Divider().padding(.leading, 56)
                            }
                        }

                        if filteredProjects.isEmpty && !showGeneral {
                            VStack(spacing: 6) {
                                Text(state.isOnline ? "暂无授权项目" : "设备离线，暂无本地缓存快照")
                                    .font(.footnote)
                                    .foregroundStyle(PlumColors.textMuted)
                            }
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 18)
                        } else {
                            ForEach(Array(filteredProjects.enumerated()), id: \.element.id) { idx, proj in
                                NavigationLink(value: AppRoute.projectTasks(
                                    runtimeId: rt.runtimeId,
                                    projectId: proj.id,
                                    projectName: proj.name,
                                    isGeneral: false
                                )) {
                                    projectRow(
                                        icon: "folder.fill",
                                        tone: proj.attentionCount > 0 ? .warning : .info,
                                        name: proj.name,
                                        subtitle: proj.runningCount > 0 ? "\(proj.runningCount) 个任务运行中" : "已授权代码项目",
                                        openCount: proj.openCount,
                                        attentionCount: proj.attentionCount,
                                        runningCount: proj.runningCount
                                    )
                                }
                                .buttonStyle(.plain)
                                if idx < filteredProjects.count - 1 {
                                    Divider().padding(.leading, 56)
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    private func projectRow(
        icon: String,
        tone: PlumTone,
        name: String,
        subtitle: String,
        openCount: Int,
        attentionCount: Int,
        runningCount: Int
    ) -> some View {
        HStack(spacing: 12) {
            PlumGlyph(icon, tone: tone, size: 34)
            VStack(alignment: .leading, spacing: 3) {
                Text(name)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(PlumColors.textPrimary)
                    .lineLimit(1)
                Text(subtitle)
                    .font(.caption)
                    .foregroundStyle(PlumColors.textMuted)
            }
            Spacer()
            HStack(spacing: 6) {
                if attentionCount > 0 {
                    PlumStatusTag("\(attentionCount) 待处理", tone: .warning)
                } else if runningCount > 0 {
                    PlumStatusTag("\(runningCount) 运行", tone: .info)
                } else {
                    Text("\(openCount)")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(PlumColors.textMuted)
                }
                Image(systemName: "chevron.right")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(PlumColors.textMuted)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .contentShape(Rectangle())
    }

    @ViewBuilder
    private func runtimeBadge(_ state: TransportConnectionState) -> some View {
        switch state {
        case .online(let route, _):
            PlumStatusTag(route.rawValue, tone: .good)
        case .connecting:
            PlumStatusTag("重连中", tone: .info)
        case .revoked:
            PlumStatusTag("已撤销", tone: .danger)
        case .offline:
            PlumStatusTag("离线缓存", tone: .muted)
        }
    }
}

/// Screen #03: Project tasks list (Open / Closed segmented view) & Screen #27 General Workspace task list.
struct ProjectTasksListView: View {
    enum TaskScope: String, CaseIterable {
        case open = "进行中"
        case closed = "已结束"
        var apiValue: String { self == .open ? "open" : "closed" }
    }

    let appModel: AppModel
    let runtimeId: String
    let projectId: String
    let projectName: String
    let isGeneral: Bool

    @State private var scope: TaskScope = .open
    @State private var tasks: [MobileTaskSummary] = []
    @State private var searchQuery = ""
    @State private var isLoading = false
    @State private var errorMessage: String? = nil

    var body: some View {
        VStack(spacing: 0) {
            Picker("范围", selection: $scope) {
                ForEach(TaskScope.allCases, id: \.self) { item in
                    Text(item.rawValue).tag(item)
                }
            }
            .pickerStyle(.segmented)
            .padding(.horizontal)
            .padding(.vertical, 10)
            .background(PlumColors.canvas)

            ScrollView {
                LazyVStack(spacing: 12) {
                    if isGeneral {
                        PlumCard {
                            HStack(spacing: 10) {
                                PlumGlyph("sparkles", tone: .brand, size: 32)
                                Text("通用对话不绑定 Git 分支，随时可在对话右上角工具菜单中一键转入任意本地代码项目。")
                                    .font(.caption)
                                    .foregroundStyle(PlumColors.textMuted)
                            }
                            .padding(12)
                        }
                    }

                    if let errorMessage {
                        Text(errorMessage)
                            .font(.footnote)
                            .foregroundStyle(PlumColors.statusDanger)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }

                    if isLoading && tasks.isEmpty {
                        ProgressView("加载任务列表…")
                            .padding(.top, 40)
                    } else if tasks.isEmpty {
                        PlumEmptyState(
                            icon: scope == .open ? "tray" : "archivebox",
                            title: scope == .open ? "暂无进行中任务" : "暂无已结束任务",
                            subtitle: scope == .open ? "点击右上角 + 发起一个新的编码或调研任务。" : "交付或关闭的任务会归档在这里。",
                            actionTitle: scope == .open ? "新建任务" : nil
                        ) {
                            openCreateForThisProject()
                        }
                    } else {
                        PlumCard {
                            VStack(spacing: 0) {
                                ForEach(Array(tasks.enumerated()), id: \.element.id) { idx, task in
                                    let key = RuntimeTaskKey(runtimeId: runtimeId, projectId: projectId, taskId: task.id)
                                    NavigationLink(value: AppRoute.taskChat(
                                        key: key,
                                        projectName: projectName,
                                        isGeneral: isGeneral
                                    )) {
                                        taskSummaryRow(task)
                                    }
                                    .buttonStyle(.plain)
                                    if idx < tasks.count - 1 {
                                        Divider().padding(.leading, 16)
                                    }
                                }
                            }
                        }
                    }
                }
                .padding()
            }
            .background(PlumColors.canvas.ignoresSafeArea())
        }
        .navigationTitle(projectName)
        .navigationBarTitleDisplayMode(.inline)
        .searchable(text: $searchQuery, prompt: "筛选任务标题")
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Button {
                    openCreateForThisProject()
                } label: {
                    Image(systemName: "plus")
                }
            }
        }
        .task(id: "\(scope.rawValue)-\(searchQuery)") {
            await loadTasks()
        }
        .refreshable {
            await loadTasks()
        }
    }

    private func openCreateForThisProject() {
        appModel.createTaskPrefillPrompt = ""
        appModel.createTaskPrefillRuntimeId = runtimeId
        appModel.createTaskPrefillProjectId = projectId
        appModel.showCreateTaskSheet = true
    }

    private func loadTasks() async {
        // Hydrate immediately from cached snapshot for open scope
        if scope == .open && searchQuery.isEmpty {
            if isGeneral {
                if let cached = appModel.snapshotsByRuntime[runtimeId]?.generalWorkspace?.openTasks {
                    tasks = cached
                }
            } else if let cached = appModel.snapshotsByRuntime[runtimeId]?.projects.first(where: { $0.id == projectId })?.openTasks {
                tasks = cached
            }
        }

        guard appModel.isRuntimeOnline(runtimeId) else { return }
        isLoading = true
        errorMessage = nil
        do {
            tasks = try await appModel.fetchProjectTasks(
                runtimeId: runtimeId,
                projectId: projectId,
                scope: scope.apiValue,
                query: searchQuery
            )
        } catch {
            if tasks.isEmpty {
                errorMessage = error.localizedDescription
            }
        }
        isLoading = false
    }

    private func taskSummaryRow(_ task: MobileTaskSummary) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .top, spacing: 8) {
                Text(task.title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(PlumColors.textPrimary)
                    .lineLimit(2)
                Spacer()
                derivedStatusBadge(task.derivedStatus)
            }
            HStack(spacing: 8) {
                if let branch = task.branch, !branch.isEmpty {
                    Label(branch, systemImage: "arrow.triangle.branch")
                        .font(.caption2.monospaced())
                        .foregroundStyle(PlumColors.textMuted)
                        .lineLimit(1)
                }
                if let diff = task.diffStats, diff.filesChanged > 0 {
                    Text("+\(diff.additions) -\(diff.deletions)")
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(PlumColors.statusGood)
                }
                Spacer()
                Text(PlumRelativeTime.format(epochMs: task.updatedAt))
                    .font(.caption2)
                    .foregroundStyle(PlumColors.textMuted)
            }
            if let reason = task.attentionReason, !reason.isEmpty {
                Text(reason)
                    .font(.caption)
                    .foregroundStyle(PlumColors.statusWarning)
                    .lineLimit(1)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .contentShape(Rectangle())
    }

    private func derivedStatusBadge(_ status: TaskDerivedStatus) -> some View {
        switch status {
        case .needsAttention: return PlumStatusTag("需处理", tone: .warning)
        case .checksFailed: return PlumStatusTag("检查失败", tone: .danger)
        case .reviewConcern: return PlumStatusTag("审查关注", tone: .warning)
        case .readyToDeliver: return PlumStatusTag("可交付", tone: .good)
        case .running: return PlumStatusTag("运行中", tone: .info)
        case .idle: return PlumStatusTag("等待中", tone: .muted)
        case .closed: return PlumStatusTag("已结束", tone: .muted)
        }
    }
}

/// Screen #27: Promote a General Workspace conversation into a concrete code project.
struct PromoteToProjectSheet: View {
    @Environment(\.dismiss) private var dismiss
    let appModel: AppModel
    let key: RuntimeTaskKey
    let currentTitle: String
    var onPromoted: (RuntimeTaskKey, String) -> Void

    @State private var selectedProjectId: String = ""
    @State private var title: String
    @State private var useWorktree = true
    @State private var closeSource = false
    @State private var initialPrompt = ""
    @State private var isSubmitting = false
    @State private var errorText: String?

    init(appModel: AppModel, key: RuntimeTaskKey, currentTitle: String, onPromoted: @escaping (RuntimeTaskKey, String) -> Void) {
        self.appModel = appModel
        self.key = key
        self.currentTitle = currentTitle
        self.onPromoted = onPromoted
        self._title = State(initialValue: currentTitle)
    }

    private var candidateProjects: [MobileProjectSummary] {
        appModel.snapshotsByRuntime[key.runtimeId]?.projects ?? []
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("目标代码项目") {
                    if candidateProjects.isEmpty {
                        Text("当前设备没有可用的本地项目")
                            .foregroundStyle(PlumColors.textMuted)
                    } else {
                        Picker("选择项目", selection: $selectedProjectId) {
                            ForEach(candidateProjects, id: \.id) { proj in
                                Text(proj.name).tag(proj.id)
                            }
                        }
                    }
                    TextField("新任务标题", text: $title)
                }

                Section("工作区与来源处理") {
                    Toggle("创建独立 Git Worktree 沙箱", isOn: $useWorktree)
                    Toggle("转入后关闭原通用对话", isOn: $closeSource)
                }

                Section("可选：转入后的首条实施指令") {
                    TextField("留空则仅迁移上下文与方案", text: $initialPrompt, axis: .vertical)
                        .lineLimit(2...5)
                }

                if let errorText {
                    Section {
                        Text(errorText).foregroundStyle(PlumColors.statusDanger).font(.footnote)
                    }
                }
            }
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
                let res = try await appModel.promoteGeneralTask(
                    runtimeId: key.runtimeId,
                    sourceTaskId: key.taskId,
                    targetProjectId: selectedProjectId,
                    title: title,
                    useWorktree: useWorktree,
                    closeSource: closeSource,
                    initialPrompt: initialPrompt
                )
                let newKey = RuntimeTaskKey(runtimeId: key.runtimeId, projectId: res.projectId, taskId: res.detail.state.id)
                appModel.showToast("已转入 \(res.projectName)")
                dismiss()
                onPromoted(newKey, res.projectName)
            } catch {
                errorText = error.localizedDescription
                isSubmitting = false
            }
        }
    }
}
