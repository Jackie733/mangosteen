import MangosteenDesignSystem
import MangosteenProtocol
import MangosteenStore
import SwiftUI

/// Full project task directory with native Open / Closed segmented switcher and swipe actions.
struct ProjectTasksView: View {
    enum TaskScope: String, CaseIterable {
        case open = "进行中"
        case closed = "已结束"
        var apiValue: String { self == .open ? "open" : "closed" }
    }

    let store: WorkspaceStore
    let runtimeId: String
    let projectId: String
    let projectName: String
    let isGeneral: Bool

    @State private var scope: TaskScope = .open
    @State private var tasks: [MobileTaskSummary] = []
    @State private var query = ""
    @State private var isLoading = false
    @State private var errorText: String? = nil

    private var isOnline: Bool {
        store.sessions.isOnline(runtimeId)
    }

    var body: some View {
        List {
            Section {
                if let errorText, tasks.isEmpty {
                    Text(errorText)
                        .font(.footnote)
                        .foregroundStyle(PlumColors.danger.text)
                } else if isLoading && tasks.isEmpty {
                    HStack {
                        Spacer()
                        ProgressView()
                        Spacer()
                    }
                    .listRowBackground(Color.clear)
                } else if tasks.isEmpty {
                    PlumEmptyView(
                        icon: scope == .open ? "tray" : "archivebox",
                        title: scope == .open ? "暂无进行中任务" : "暂无已结束任务",
                        subtitle: scope == .open ? "点击右上角随时在此发起新任务。" : "交付或关闭的任务会归档在这里。",
                        actionTitle: scope == .open ? "发起任务" : nil
                    ) {
                        store.openQuickCompose(runtimeId: runtimeId, projectId: projectId)
                    }
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
                } else {
                    ForEach(tasks, id: \.id) { task in
                        let key = RuntimeTaskKey(runtimeId: runtimeId, projectId: projectId, taskId: task.id)
                        NavigationLink(value: AppRoute.taskChat(
                            key: key,
                            projectName: projectName,
                            isGeneral: isGeneral
                        )) {
                            TaskSummaryRow(task: task, online: isOnline, contextPrefix: nil)
                        }
                        .listRowInsets(EdgeInsets())
                        .listRowBackground(PlumColors.surfacePaper)
                        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                            if task.status == "open" {
                                Button(role: .destructive) {
                                    Task {
                                        try? await store.closeTask(key: key)
                                        await loadTasks()
                                    }
                                } label: {
                                    Label("结束", systemImage: "archivebox")
                                }
                            } else {
                                Button {
                                    Task {
                                        try? await store.reopenTask(key: key)
                                        await loadTasks()
                                    }
                                } label: {
                                    Label("重开", systemImage: "arrow.uturn.backward")
                                }
                                .tint(PlumColors.brand)
                            }
                            if task.derivedStatus.requiresAttention {
                                Button {
                                    Task {
                                        try? await store.dismissAttention(key: key)
                                        await loadTasks()
                                    }
                                } label: {
                                    Label("暂不提醒", systemImage: "bell.slash")
                                }
                                .tint(PlumColors.warning.solid)
                            }
                        }
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(PlumColors.surfaceNavigator.ignoresSafeArea())
        .navigationTitle(projectName)
        .navigationBarTitleDisplayMode(.large)
        .searchable(text: $query, prompt: "筛选任务标题")
        .safeAreaInset(edge: .top) {
            Picker("范围", selection: $scope) {
                ForEach(TaskScope.allCases, id: \.self) { item in
                    Text(item.rawValue).tag(item)
                }
            }
            .pickerStyle(.segmented)
            .padding(.horizontal, PlumSpacing.lg)
            .padding(.vertical, 8)
            .background(PlumColors.surfaceNavigator)
        }
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    PlumHaptics.soft()
                    store.openQuickCompose(runtimeId: runtimeId, projectId: projectId)
                } label: {
                    Image(systemName: "square.and.pencil")
                }
            }
        }
        .task(id: "\(scope.rawValue)-\(query)") {
            await loadTasks()
        }
        .refreshable {
            await loadTasks()
        }
    }

    private func loadTasks() async {
        if scope == .open && query.isEmpty {
            if isGeneral {
                if let cached = store.snapshotsByRuntime[runtimeId]?.generalWorkspace?.openTasks {
                    tasks = cached
                }
            } else if let cached = store.snapshotsByRuntime[runtimeId]?.projects.first(where: { $0.id == projectId })?.openTasks {
                tasks = cached
            }
        }

        guard isOnline else { return }
        isLoading = true
        errorText = nil
        do {
            tasks = try await store.fetchProjectTasks(
                runtimeId: runtimeId,
                projectId: projectId,
                scope: scope.apiValue,
                query: query
            )
        } catch {
            if tasks.isEmpty { errorText = error.localizedDescription }
        }
        isLoading = false
    }
}

/// Progressive disclosure list for offline-saved local drafts (never auto-sent on reconnect).
struct DraftsInboxView: View {
    let store: WorkspaceStore

    var body: some View {
        List {
            if store.localDrafts.isEmpty {
                PlumEmptyView(
                    icon: "square.and.pencil",
                    title: "暂无待确认草稿",
                    subtitle: "断网时或通过快捷指令记录的内容会安全存放在本机。"
                )
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
            } else {
                Section {
                    ForEach(store.localDrafts) { draft in
                        VStack(alignment: .leading, spacing: 6) {
                            Text(draft.text)
                                .font(.body)
                                .foregroundStyle(PlumColors.textPrimary)
                                .lineLimit(4)
                            HStack {
                                Text(PlumRelativeTime.verbose(epochMs: draft.updatedAt))
                                    .font(.caption)
                                    .foregroundStyle(PlumColors.textTertiary)
                                Spacer()
                                Button("继续编辑发送") {
                                    PlumHaptics.soft()
                                    store.openQuickCompose(
                                        prompt: draft.text,
                                        runtimeId: draft.runtimeId == "_quick_" ? nil : draft.runtimeId,
                                        projectId: draft.projectId == "_quick_" ? nil : draft.projectId
                                    )
                                }
                                .font(.footnote.weight(.semibold))
                                .foregroundStyle(PlumColors.brand)
                            }
                        }
                        .padding(.vertical, 4)
                        .listRowBackground(PlumColors.surfacePaper)
                        .swipeActions(edge: .trailing) {
                            Button(role: .destructive) {
                                PlumHaptics.light()
                                store.deleteDraft(draft)
                            } label: {
                                Label("删除", systemImage: "trash")
                            }
                        }
                    }
                } footer: {
                    Text("草稿仅保存在本机，电脑恢复在线后需由你手动确认发送。")
                }
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(PlumColors.surfaceNavigator.ignoresSafeArea())
        .navigationTitle("待确认草稿")
        .navigationBarTitleDisplayMode(.large)
    }
}
