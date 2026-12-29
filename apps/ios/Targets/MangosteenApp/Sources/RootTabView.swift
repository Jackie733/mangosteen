import MangosteenDesignSystem
import MangosteenProtocol
import MangosteenStore
import MangosteenTransport
import SwiftUI

struct RootTabView: View {
    @Bindable var appModel: AppModel

    var body: some View {
        ZStack(alignment: .top) {
            TabView(selection: $appModel.selectedTab) {
                NavigationStack(path: $appModel.inboxPath) {
                    InboxTabView(appModel: appModel)
                        .navigationDestination(for: AppRoute.self) { route in
                            routeDestination(route, path: $appModel.inboxPath)
                        }
                }
                .tabItem { Label("收件箱", systemImage: "tray.fill") }
                .badge(appModel.unifiedInbox.onlineBadgeCount)
                .tag(AppModel.TopTab.inbox)

                NavigationStack(path: $appModel.projectsPath) {
                    ProjectsTabView(appModel: appModel)
                        .navigationDestination(for: AppRoute.self) { route in
                            routeDestination(route, path: $appModel.projectsPath)
                        }
                }
                .tabItem { Label("项目", systemImage: "folder.fill") }
                .tag(AppModel.TopTab.projects)

                NavigationStack(path: $appModel.devicesPath) {
                    DevicesTabView(appModel: appModel)
                        .navigationDestination(for: AppRoute.self) { route in
                            routeDestination(route, path: $appModel.devicesPath)
                        }
                }
                .tabItem { Label("设备", systemImage: "desktopcomputer") }
                .tag(AppModel.TopTab.devices)

                NavigationStack(path: $appModel.settingsPath) {
                    SettingsTabView(appModel: appModel)
                        .navigationDestination(for: AppRoute.self) { route in
                            routeDestination(route, path: $appModel.settingsPath)
                        }
                }
                .tabItem { Label("设置", systemImage: "gearshape.fill") }
                .tag(AppModel.TopTab.settings)
            }
            .tint(PlumColors.brand)

            VStack(spacing: 6) {
                if let banner = appModel.pendingDeepLinkBanner {
                    HStack(spacing: 8) {
                        ProgressView().tint(.white).scaleEffect(0.8)
                        Text(banner).font(.caption.weight(.medium)).foregroundStyle(.white)
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                    .background(PlumColors.brand)
                    .clipShape(Capsule())
                    .shadow(radius: 6)
                }

                if let toast = appModel.toastMessage {
                    Text(toast)
                        .font(.footnote.weight(.medium))
                        .padding(.horizontal, 14)
                        .padding(.vertical, 9)
                        .background(.ultraThinMaterial)
                        .clipShape(Capsule())
                        .shadow(radius: 6)
                }
            }
            .padding(.top, 10)
            .animation(.easeInOut(duration: 0.2), value: appModel.toastMessage)
        }
        .sheet(isPresented: $appModel.showPairingSheet, onDismiss: {
            appModel.activePairingInvite = nil
        }) {
            PairingFlowSheet(appModel: appModel, initialInvite: appModel.activePairingInvite)
        }
        .sheet(isPresented: $appModel.showCreateTaskSheet) {
            CreateTaskView(
                appModel: appModel,
                initialPrompt: appModel.createTaskPrefillPrompt,
                initialRuntimeId: appModel.createTaskPrefillRuntimeId,
                initialProjectId: appModel.createTaskPrefillProjectId
            ) { key, projectName, isGeneral in
                appModel.selectedTab = .inbox
                appModel.inboxPath.append(AppRoute.taskChat(key: key, projectName: projectName, isGeneral: isGeneral))
            }
        }
        .sheet(isPresented: $appModel.showWelcomeSheet) {
            WelcomeView(appModel: appModel) {
                appModel.showPairingSheet = true
            }
        }
        .onAppear {
            if appModel.pairedRuntimes.isEmpty && !appModel.hasSeenWelcome {
                appModel.showWelcomeSheet = true
            }
        }
    }

    @ViewBuilder
    private func routeDestination(_ route: AppRoute, path: Binding<NavigationPath>) -> some View {
        switch route {
        case .projectTasks(let runtimeId, let projectId, let projectName, let isGeneral):
            ProjectTasksListView(
                appModel: appModel,
                runtimeId: runtimeId,
                projectId: projectId,
                projectName: projectName,
                isGeneral: isGeneral
            )
        case .taskChat(let key, let projectName, let isGeneral):
            TaskChatView(appModel: appModel, key: key, projectName: projectName, isGeneral: isGeneral)
        case .approval(let runtimeId, let item):
            ApprovalConfirmationView(appModel: appModel, runtimeId: runtimeId, item: item) { resolved in
                path.wrappedValue.append(AppRoute.staleInteraction(
                    runtimeId: runtimeId,
                    projectId: item.projectId,
                    taskId: item.taskId,
                    resolved: resolved,
                    message: resolved?.message ?? "该请求已在电脑端处理完成"
                ))
            }
        case .questionForm(let runtimeId, let item):
            QuestionFormView(appModel: appModel, runtimeId: runtimeId, item: item)
        case .staleInteraction(let runtimeId, let projectId, let taskId, let resolved, let message):
            StaleInteractionView(
                appModel: appModel,
                runtimeId: runtimeId,
                projectId: projectId,
                taskId: taskId,
                resolved: resolved,
                message: message
            )
        case .deviceDetail(let runtimeId):
            DeviceDetailView(appModel: appModel, runtimeId: runtimeId)
        case .deviceOffline(let runtimeId):
            DeviceOfflineView(appModel: appModel, runtimeId: runtimeId)
        case .deviceRevoked(let runtimeId, let reason):
            DeviceRevokedView(appModel: appModel, runtimeId: runtimeId, reason: reason)
        case .notificationsSettings:
            NotificationsSettingsView(appModel: appModel)
        case .privacySettings:
            PrivacySecurityView(appModel: appModel)
        case .terminalBoundary:
            TerminalBoundaryView()
        }
    }
}

/// Screen #01: Unified Cross-Device Inbox with Hero Priority Card, Offline Device Banner,
/// Attention / Running groups, Unknown Write Reconciliation, and Local Drafts.
struct InboxTabView: View {
    let appModel: AppModel
    @State private var searchText = ""

    private var query: String {
        searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    var body: some View {
        let merged = appModel.unifiedInbox
        let attention = merged.attention.filter(matchesQuery)
        let running = merged.running.filter(matchesQuery)
        let pendingElics = appModel.allPendingElicitations

        ScrollView {
            LazyVStack(spacing: 16) {
                if appModel.pairedRuntimes.isEmpty {
                    heroEmptyCard
                } else {
                    heroSummaryCard(
                        onlineAttention: merged.onlineBadgeCount,
                        runningCount: merged.running.count,
                        topElicitation: pendingElics.first,
                        topAttention: merged.attention.first
                    )

                    if !appModel.offlineRuntimes.isEmpty {
                        offlineRuntimesBar(appModel.offlineRuntimes)
                    }

                    if !appModel.pendingOps.isEmpty {
                        pendingOpsSection(appModel.pendingOps)
                    }

                    if !pendingElics.isEmpty && query.isEmpty {
                        PlumSectionHeader("立即需要你确认", trailing: "\(pendingElics.count)")
                        PlumCard {
                            VStack(spacing: 0) {
                                ForEach(Array(pendingElics.enumerated()), id: \.element.item.id) { idx, pair in
                                    let isHighRisk = ElicitationHelper.classifyRisk(pair.item) == .highRisk
                                    NavigationLink(value: isHighRisk
                                        ? AppRoute.approval(runtimeId: pair.runtime.runtimeId, item: pair.item)
                                        : AppRoute.questionForm(runtimeId: pair.runtime.runtimeId, item: pair.item)
                                    ) {
                                        HStack(spacing: 12) {
                                            PlumGlyph(
                                                isHighRisk ? "exclamationmark.shield.fill" : "questionmark.bubble.fill",
                                                tone: .warning,
                                                size: 34
                                            )
                                            VStack(alignment: .leading, spacing: 3) {
                                                Text(pair.item.message)
                                                    .font(.subheadline.weight(.semibold))
                                                    .foregroundStyle(PlumColors.textPrimary)
                                                    .lineLimit(2)
                                                Text("\(pair.runtime.displayName) · \(appModel.projectName(runtimeId: pair.runtime.runtimeId, projectId: pair.item.projectId ?? "__general__"))")
                                                    .font(.caption)
                                                    .foregroundStyle(PlumColors.textMuted)
                                            }
                                            Spacer()
                                            PlumStatusTag(isHighRisk ? "待确认" : "待回答", tone: .warning)
                                        }
                                        .padding(14)
                                        .contentShape(Rectangle())
                                    }
                                    .buttonStyle(.plain)
                                    if idx < pendingElics.count - 1 {
                                        Divider().padding(.leading, 58)
                                    }
                                }
                            }
                        }
                    }

                    if !attention.isEmpty {
                        PlumSectionHeader("待你处理", trailing: "\(attention.count)")
                        inboxCardList(attention)
                    }

                    if !running.isEmpty {
                        PlumSectionHeader("后台运行中", trailing: "\(running.count)")
                        inboxCardList(running)
                    }

                    if attention.isEmpty && running.isEmpty && pendingElics.isEmpty {
                        PlumEmptyState(
                            icon: "checkmark.circle",
                            title: query.isEmpty ? "所有任务都已顺畅推进" : "没有匹配的任务",
                            subtitle: query.isEmpty ? "目前没有阻塞或需要审批的事项，点击右上角 + 可随时派发新任务。" : "换个关键词试试看。",
                            actionTitle: query.isEmpty ? "新建任务" : nil
                        ) {
                            openCreateTask()
                        }
                    }
                }

                if !appModel.localDrafts.isEmpty {
                    PlumSectionHeader("本机待确认草稿（联网后不自动发送）", trailing: "\(appModel.localDrafts.count)")
                    PlumCard {
                        VStack(spacing: 0) {
                            ForEach(Array(appModel.localDrafts.enumerated()), id: \.element.id) { idx, draft in
                                HStack(alignment: .top, spacing: 10) {
                                    PlumGlyph("square.and.pencil", tone: .brand, size: 30)
                                    VStack(alignment: .leading, spacing: 4) {
                                        Text(draft.text)
                                            .font(.subheadline)
                                            .foregroundStyle(PlumColors.textPrimary)
                                            .lineLimit(3)
                                        Text(PlumRelativeTime.format(epochMs: draft.updatedAt))
                                            .font(.caption2)
                                            .foregroundStyle(PlumColors.textMuted)
                                    }
                                    Spacer()
                                    Button("去发送") {
                                        appModel.createTaskPrefillPrompt = draft.text
                                        appModel.createTaskPrefillRuntimeId = draft.runtimeId == "_quick_" ? nil : draft.runtimeId
                                        appModel.createTaskPrefillProjectId = draft.projectId == "_quick_" ? nil : draft.projectId
                                        appModel.showCreateTaskSheet = true
                                    }
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(PlumColors.brand)

                                    Button {
                                        appModel.deleteDraft(draft)
                                    } label: {
                                        Image(systemName: "trash")
                                            .font(.caption)
                                            .foregroundStyle(PlumColors.textMuted)
                                    }
                                }
                                .padding(14)
                                if idx < appModel.localDrafts.count - 1 {
                                    Divider().padding(.leading, 54)
                                }
                            }
                        }
                    }
                }
            }
            .padding()
        }
        .background(PlumColors.canvas.ignoresSafeArea())
        .navigationTitle("收件箱")
        .searchable(text: $searchText, prompt: "搜索待处理任务或项目")
        .refreshable {
            await appModel.refreshAllOnlineSnapshots()
        }
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Button {
                    openCreateTask()
                } label: {
                    Image(systemName: "square.and.pencil")
                        .foregroundStyle(PlumColors.brand)
                }
                .disabled(appModel.pairedRuntimes.isEmpty)
            }
        }
    }

    private var heroEmptyCard: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                MangosteenFlowerMark(size: 38)
                Spacer()
                Text("Noise E2EE")
                    .font(.caption2.weight(.semibold))
                    .padding(.horizontal, 9)
                    .padding(.vertical, 4)
                    .background(.white.opacity(0.2))
                    .foregroundStyle(.white)
                    .clipShape(Capsule())
            }
            Text("配对你的开发电脑")
                .font(.title2.bold())
                .foregroundStyle(.white)
            Text("扫描电脑端 `mgs mobile pair` 二维码，即可安全审批、追问、看 Diff 与确认交付。")
                .font(.subheadline)
                .foregroundStyle(.white.opacity(0.88))
            Button {
                appModel.showPairingSheet = true
            } label: {
                Text("扫码配对")
                    .font(.subheadline.weight(.semibold))
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 12)
                    .background(.white)
                    .foregroundStyle(Color(red: 0x56 / 255, green: 0x20 / 255, blue: 0x4F / 255))
                    .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
            }
        }
        .padding(20)
        .background(PlumColors.heroGradient)
        .clipShape(RoundedRectangle(cornerRadius: 24, style: .continuous))
    }

    private func heroSummaryCard(
        onlineAttention: Int,
        runningCount: Int,
        topElicitation: (runtime: PairedRuntimeRecord, item: PendingElicitationItem)?,
        topAttention: UnifiedInboxEntry?
    ) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text(onlineAttention > 0 ? "\(onlineAttention) 项待你拍板" : "工作台运行平稳")
                    .font(.title3.bold())
                    .foregroundStyle(.white)
                Spacer()
                Text("\(runningCount) 运行中")
                    .font(.caption.weight(.semibold))
                    .padding(.horizontal, 9)
                    .padding(.vertical, 4)
                    .background(.white.opacity(0.2))
                    .foregroundStyle(.white)
                    .clipShape(Capsule())
            }

            if let top = topElicitation {
                let isHighRisk = ElicitationHelper.classifyRisk(top.item) == .highRisk
                NavigationLink(value: isHighRisk
                    ? AppRoute.approval(runtimeId: top.runtime.runtimeId, item: top.item)
                    : AppRoute.questionForm(runtimeId: top.runtime.runtimeId, item: top.item)
                ) {
                    HStack {
                        VStack(alignment: .leading, spacing: 3) {
                            Text(isHighRisk ? "最紧急：待审批操作" : "最紧急：Agent 等你回答")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(.white.opacity(0.8))
                            Text(top.item.message)
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(.white)
                                .lineLimit(2)
                        }
                        Spacer()
                        Image(systemName: "arrow.right.circle.fill")
                            .font(.title3)
                            .foregroundStyle(.white)
                    }
                    .padding(12)
                    .background(.white.opacity(0.16))
                    .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                }
                .buttonStyle(.plain)
            } else if let top = topAttention {
                NavigationLink(value: AppRoute.taskChat(
                    key: top.key,
                    projectName: top.projectName,
                    isGeneral: top.key.projectId == "__general__"
                )) {
                    HStack {
                        VStack(alignment: .leading, spacing: 3) {
                            Text("\(top.runtimeName) · \(top.projectName)")
                                .font(.caption2)
                                .foregroundStyle(.white.opacity(0.8))
                            Text(top.task.title)
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(.white)
                                .lineLimit(1)
                        }
                        Spacer()
                        Image(systemName: "arrow.right.circle.fill")
                            .font(.title3)
                            .foregroundStyle(.white)
                    }
                    .padding(12)
                    .background(.white.opacity(0.16))
                    .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                }
                .buttonStyle(.plain)
            }
        }
        .padding(18)
        .background(PlumColors.heroGradient)
        .clipShape(RoundedRectangle(cornerRadius: 24, style: .continuous))
    }

    private func offlineRuntimesBar(_ runtimes: [PairedRuntimeRecord]) -> some View {
        let first = runtimes[0]
        return NavigationLink(value: AppRoute.deviceOffline(runtimeId: first.runtimeId)) {
            HStack(spacing: 10) {
                Image(systemName: "wifi.slash")
                    .foregroundStyle(PlumColors.statusWarning)
                Text(runtimes.count == 1
                     ? "\(first.displayName) 当前离线（显示缓存，不计入角标）"
                     : "\(runtimes.count) 台开发设备当前离线")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(PlumColors.statusWarning)
                Spacer()
                Image(systemName: "chevron.right")
                    .font(.caption2)
                    .foregroundStyle(PlumColors.statusWarning)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(PlumColors.statusWarningSoft)
            .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        }
        .buttonStyle(.plain)
    }

    private func pendingOpsSection(_ ops: [PendingWriteOperation]) -> some View {
        PlumCard {
            VStack(alignment: .leading, spacing: 8) {
                Text("断网前未确认结果的操作（防重复提交）")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(PlumColors.statusWarning)
                ForEach(ops) { op in
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(op.summary).font(.caption.weight(.semibold))
                            Text("状态：\(op.state == .unknown ? "待核实" : "发送中")")
                                .font(.caption2)
                                .foregroundStyle(PlumColors.textMuted)
                        }
                        Spacer()
                        Button("核实") {
                            Task { await appModel.reconcilePendingOps(runtimeId: op.runtimeId) }
                        }
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(PlumColors.brand)
                        Button("忽略") {
                            appModel.clearPendingOp(idempotencyKey: op.idempotencyKey)
                        }
                        .font(.caption)
                        .foregroundStyle(PlumColors.textMuted)
                    }
                }
            }
            .padding(14)
        }
    }

    private func inboxCardList(_ entries: [UnifiedInboxEntry]) -> some View {
        PlumCard {
            VStack(spacing: 0) {
                ForEach(Array(entries.enumerated()), id: \.element.id) { idx, entry in
                    NavigationLink(value: AppRoute.taskChat(
                        key: entry.key,
                        projectName: entry.projectName,
                        isGeneral: entry.key.projectId == "__general__"
                    )) {
                        VStack(alignment: .leading, spacing: 6) {
                            HStack(alignment: .top, spacing: 8) {
                                Text(entry.task.title)
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(PlumColors.textPrimary)
                                    .lineLimit(2)
                                Spacer()
                                statusTag(entry.derivedStatus, online: entry.isRuntimeOnline)
                            }
                            HStack(spacing: 6) {
                                Text("\(entry.runtimeName) · \(entry.projectName)")
                                    .font(.caption)
                                    .foregroundStyle(PlumColors.textMuted)
                                    .lineLimit(1)
                                Spacer()
                                Text(PlumRelativeTime.format(epochMs: entry.task.updatedAt))
                                    .font(.caption2)
                                    .foregroundStyle(PlumColors.textMuted)
                            }
                            if let reason = entry.task.attentionReason, !reason.isEmpty {
                                Text(reason)
                                    .font(.caption)
                                    .foregroundStyle(PlumColors.statusWarning)
                                    .lineLimit(1)
                            }
                        }
                        .padding(14)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    if idx < entries.count - 1 {
                        Divider().padding(.leading, 14)
                    }
                }
            }
        }
    }

    private func statusTag(_ status: TaskDerivedStatus, online: Bool) -> some View {
        if !online { return PlumStatusTag("离线缓存", tone: .muted) }
        switch status {
        case .needsAttention: return PlumStatusTag("需处理", tone: .warning)
        case .checksFailed: return PlumStatusTag("检查失败", tone: .danger)
        case .reviewConcern: return PlumStatusTag("审查关注", tone: .warning)
        case .readyToDeliver: return PlumStatusTag("可交付", tone: .good)
        case .running: return PlumStatusTag("运行中", tone: .info)
        case .idle: return PlumStatusTag("空闲", tone: .muted)
        case .closed: return PlumStatusTag("已结束", tone: .muted)
        }
    }

    private func matchesQuery(_ entry: UnifiedInboxEntry) -> Bool {
        if query.isEmpty { return true }
        return entry.task.title.lowercased().contains(query)
            || entry.projectName.lowercased().contains(query)
            || entry.runtimeName.lowercased().contains(query)
    }

    private func openCreateTask() {
        appModel.createTaskPrefillPrompt = ""
        appModel.createTaskPrefillRuntimeId = nil
        appModel.createTaskPrefillProjectId = nil
        appModel.showCreateTaskSheet = true
    }
}
