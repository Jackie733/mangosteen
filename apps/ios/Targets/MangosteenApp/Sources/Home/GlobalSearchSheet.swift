import MangosteenDesignSystem
import MangosteenProtocol
import SwiftUI

/// Zoom-expanded cross-device global search covering tasks, projects, and drafts.
struct GlobalSearchSheet: View {
    @Environment(\.dismiss) private var dismiss
    let store: WorkspaceStore
    let onSelect: (AppRoute) -> Void

    @State private var query = ""
    @FocusState private var searchFocused: Bool

    private var normalized: String {
        query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    private struct SearchTaskHit: Identifiable {
        var id: RuntimeTaskKey { key }
        let key: RuntimeTaskKey
        let task: MobileTaskSummary
        let projectName: String
        let runtimeName: String
        let online: Bool
        let isGeneral: Bool
    }

    private var matchingTasks: [SearchTaskHit] {
        var results: [SearchTaskHit] = []
        for rt in store.sessions.pairedRuntimes {
            guard let snap = store.snapshotsByRuntime[rt.runtimeId] else { continue }
            let online = store.sessions.isOnline(rt.runtimeId)

            if let gen = snap.generalWorkspace {
                for t in gen.openTasks ?? [] where matches(t, projectName: "通用对话", runtimeName: rt.displayName) {
                    results.append(SearchTaskHit(
                        key: RuntimeTaskKey(runtimeId: rt.runtimeId, projectId: "__general__", taskId: t.id),
                        task: t,
                        projectName: "通用对话",
                        runtimeName: rt.displayName,
                        online: online,
                        isGeneral: true
                    ))
                }
            }
            for proj in snap.projects {
                for t in proj.openTasks ?? [] where matches(t, projectName: proj.name, runtimeName: rt.displayName) {
                    results.append(SearchTaskHit(
                        key: RuntimeTaskKey(runtimeId: rt.runtimeId, projectId: proj.id, taskId: t.id),
                        task: t,
                        projectName: proj.name,
                        runtimeName: rt.displayName,
                        online: online,
                        isGeneral: false
                    ))
                }
            }
        }
        return results.sorted { $0.task.updatedAt > $1.task.updatedAt }
    }

    private var matchingProjects: [ProjectTaskGroup] {
        guard !normalized.isEmpty else { return [] }
        return store.projectGroups.filter {
            $0.projectName.lowercased().contains(normalized) || $0.runtimeName.lowercased().contains(normalized)
        }
    }

    var body: some View {
        NavigationStack {
            List {
                if !matchingProjects.isEmpty {
                    Section("项目") {
                        ForEach(matchingProjects) { group in
                            Button {
                                onSelect(.projectTasks(
                                    runtimeId: group.runtimeId,
                                    projectId: group.projectId,
                                    projectName: group.projectName,
                                    isGeneral: false
                                ))
                            } label: {
                                HStack(spacing: 12) {
                                    Image(systemName: "folder")
                                        .foregroundStyle(PlumColors.brand)
                                    Text(group.projectName)
                                        .font(.body.weight(.medium))
                                        .foregroundStyle(PlumColors.textPrimary)
                                    Spacer()
                                    Text("\(group.openCount)")
                                        .font(.footnote.monospacedDigit())
                                        .foregroundStyle(PlumColors.textSecondary)
                                }
                            }
                            .listRowBackground(PlumColors.surfacePaper)
                        }
                    }
                }

                Section(normalized.isEmpty ? "最近活跃" : "任务") {
                    if matchingTasks.isEmpty {
                        PlumEmptyView(
                            icon: "magnifyingglass",
                            title: "没有找到匹配项",
                            subtitle: "试试搜索任务标题、分支名或项目名称。"
                        )
                        .listRowBackground(Color.clear)
                        .listRowSeparator(.hidden)
                    } else {
                        ForEach(matchingTasks.prefix(30), id: \.key) { item in
                            Button {
                                onSelect(.taskChat(key: item.key, projectName: item.projectName, isGeneral: item.isGeneral))
                            } label: {
                                TaskSummaryRow(
                                    task: item.task,
                                    online: item.online,
                                    contextPrefix: store.sessions.pairedRuntimes.count > 1
                                        ? "\(item.runtimeName) · \(item.projectName)"
                                        : item.projectName
                                )
                            }
                            .buttonStyle(.plain)
                            .listRowInsets(EdgeInsets())
                            .listRowBackground(PlumColors.surfacePaper)
                        }
                    }
                }
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .background(PlumColors.surfaceNavigator.ignoresSafeArea())
            .navigationTitle("搜索")
            .navigationBarTitleDisplayMode(.inline)
            .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "搜索任务、项目或分支")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
            }
        }
    }

    private func matches(_ task: MobileTaskSummary, projectName: String, runtimeName: String) -> Bool {
        guard !normalized.isEmpty else { return true }
        if task.title.lowercased().contains(normalized) { return true }
        if projectName.lowercased().contains(normalized) { return true }
        if runtimeName.lowercased().contains(normalized) { return true }
        if let br = task.branch, br.lowercased().contains(normalized) { return true }
        return false
    }
}
