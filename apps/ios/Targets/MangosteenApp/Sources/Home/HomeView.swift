import MangosteenDesignSystem
import MangosteenProtocol
import MangosteenStore
import MangosteenTransport
import SwiftUI
import UIKit

/// Option A: Zero-Tab Unified Home built around iOS 27 spatial best practices.
///
/// Anti-flattening architecture:
/// 1. Two physical planes: solid `surfaceNavigator` + Inset Grouped `surfacePaper` content,
///    and floating Liquid Glass chrome (top device pill, bottom Search + Quick Compose dock).
/// 2. Focal Attention Deck: single-card-height paged horizontal carousel when approvals exist (0pt when clear).
/// 3. Native Large Title scope Menu replaces cluttered web-style filter tag walls.
/// 4. Strict 2-line / 3-unit task rows with automatic context deduplication + swipe/context gestures.
struct HomeView: View {
    @Bindable var store: WorkspaceStore
    @Namespace private var zoomNamespace
    @State private var focusDeckIndex = 0
    @State private var resolvingElicitationId: String? = nil

    var body: some View {
        NavigationStack(path: $store.navigationPath) {
            ZStack(alignment: .bottom) {
                contentBody
                    .ignoresSafeArea(.keyboard, edges: .bottom)

                if !store.sessions.pairedRuntimes.isEmpty {
                    floatingControlDock
                        .opacity(store.showQuickCompose ? 0 : 1)
                        .allowsHitTesting(!store.showQuickCompose)
                        .ignoresSafeArea(.keyboard, edges: .bottom)
                        .animation(.easeOut(duration: 0.16), value: store.showQuickCompose)
                }

                if store.showQuickCompose {
                    Color.black.opacity(0.40)
                        .ignoresSafeArea()
                        .onTapGesture {
                            dismissQuickCompose(animated: true)
                        }
                        .transition(.opacity)
                        .zIndex(19)

                    QuickComposeSheet(
                        store: store,
                        initialPrompt: store.composePrefillPrompt,
                        initialRuntimeId: store.composePrefillRuntimeId,
                        initialProjectId: store.composePrefillProjectId,
                        autoStartVoice: store.composeAutoStartVoice,
                        onCreated: { key, projectName, isGeneral in
                            dismissQuickCompose(animated: false)
                            store.navigationPath.append(AppRoute.taskChat(
                                key: key,
                                projectName: projectName,
                                isGeneral: isGeneral
                            ))
                        },
                        onDismiss: {
                            dismissQuickCompose(animated: true)
                        }
                    )
                    .transition(.opacity)
                    .zIndex(20)
                }
            }
            .overlay(alignment: .top) {
                if let banner = store.alertBanner {
                    floatingBanner(message: banner.message, isError: banner.isError)
                        .transition(.move(edge: .top).combined(with: .opacity))
                }
            }
            .animation(.snappy(duration: 0.25), value: store.alertBanner?.message)
            .background(PlumColors.surfaceNavigator.ignoresSafeArea())
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    deviceScopePill
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        PlumHaptics.selection()
                        store.showSettingsSheet = true
                    } label: {
                        Image(systemName: "gearshape")
                            .font(.body.weight(.medium))
                            .foregroundStyle(PlumColors.textPrimary)
                    }
                    .accessibilityLabel("设置")
                }
            }
            .navigationDestination(for: AppRoute.self) { route in
                routeDestination(route)
            }
        }
        .tint(PlumColors.brand)
        .sheet(isPresented: $store.showDeviceSwitcher) {
            DeviceSwitcherSheet(store: store)
                .presentationDetents([.medium, .large])
                .presentationCornerRadius(PlumRadius.sheet)
        }
        .sheet(isPresented: $store.showSettingsSheet) {
            SettingsSheet(store: store)
                .presentationDetents([.large])
                .presentationCornerRadius(PlumRadius.sheet)
        }
        .sheet(isPresented: $store.showPairingSheet, onDismiss: {
            store.activePairingInvite = nil
        }) {
            PairingFlowSheet(store: store, initialInvite: store.activePairingInvite)
                .presentationCornerRadius(PlumRadius.sheet)
        }
        .sheet(isPresented: $store.showSearchSheet) {
            GlobalSearchSheet(store: store) { route in
                store.showSearchSheet = false
                store.navigationPath.append(route)
            }
            .navigationTransition(.zoom(sourceID: "search-dock", in: zoomNamespace))
        }
    }

    // MARK: - Main Scrollable Content

    private func dismissQuickCompose(animated: Bool) {
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
        if animated {
            withAnimation(.easeOut(duration: 0.18)) {
                store.showQuickCompose = false
            }
        } else {
            var tx = Transaction()
            tx.disablesAnimations = true
            withTransaction(tx) {
                store.showQuickCompose = false
            }
        }
    }

    @ViewBuilder
    private var contentBody: some View {
        if store.sessions.pairedRuntimes.isEmpty {
            unpairedWelcomeView
        } else {
            let focusItems = store.focusElicitations
            let inbox = store.scopedInbox
            let projectGroups = store.projectGroups
            let generalGroups = store.generalGroups

            ScrollView {
                LazyVStack(alignment: .leading, spacing: 22) {
                    scopeLargeTitleHeader(
                        attentionCount: focusItems.count + inbox.onlineBadgeCount,
                        runningCount: inbox.running.count
                    )

                    if !store.pendingOps.isEmpty {
                        pendingOpsStrip(store.pendingOps)
                    }

                    if !focusItems.isEmpty {
                        focusAttentionDeck(focusItems)
                    }

                    if !inbox.running.isEmpty {
                        runningSection(inbox.running)
                    }

                    if case .general = store.projectFilter {
                        generalExpandedSections(generalGroups)
                    } else {
                        projectGroupedSections(projectGroups)
                        secondaryDisclosureGroup
                    }
                }
                .padding(.horizontal, PlumSpacing.lg)
                .padding(.top, 6)
                .padding(.bottom, 108)
            }
            .refreshable {
                await store.refreshAllOnlineSnapshots()
            }
        }
    }

    // MARK: - Top Device Scope Pill

    private var deviceScopePill: some View {
        Button {
            PlumHaptics.selection()
            store.showDeviceSwitcher = true
        } label: {
            HStack(spacing: 6) {
                Circle()
                    .fill(scopeDotColor)
                    .frame(width: 7, height: 7)
                Text(scopeDeviceLabel)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(PlumColors.textPrimary)
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
                Image(systemName: "chevron.down")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(PlumColors.textTertiary)
            }
            .padding(.horizontal, 6)
            .fixedSize(horizontal: true, vertical: false)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("切换开发设备，当前 \(scopeDeviceLabel)")
    }

    private var scopeDeviceLabel: String {
        if store.sessions.pairedRuntimes.isEmpty {
            return "未配对设备"
        }
        if let rid = store.selectedRuntimeId, let rt = store.sessions.runtime(for: rid) {
            return rt.displayName
        }
        if store.sessions.pairedRuntimes.count == 1, let only = store.sessions.pairedRuntimes.first {
            return only.displayName
        }
        let online = store.sessions.onlineCount
        return online > 0 ? "全部设备 · \(online) 在线" : "全部设备 · 离线"
    }

    private var scopeDotColor: Color {
        if store.sessions.pairedRuntimes.isEmpty {
            return PlumColors.textTertiary
        }
        if let rid = store.selectedRuntimeId {
            let st = store.sessions.state(for: rid)
            if st.isOnline { return PlumColors.success.raw }
            if st.isRevoked { return PlumColors.danger.raw }
            return PlumColors.warning.raw
        }
        return store.sessions.onlineCount > 0 ? PlumColors.success.raw : PlumColors.warning.raw
    }

    // MARK: - Large Title + Native Scope Filter Menu (Zero Tag Wall)

    private func scopeLargeTitleHeader(attentionCount: Int, runningCount: Int) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Menu {
                Button {
                    PlumHaptics.selection()
                    store.projectFilter = .all
                } label: {
                    Label("全部任务", systemImage: store.projectFilter == .all ? "checkmark" : "square.stack")
                }

                Button {
                    PlumHaptics.selection()
                    store.projectFilter = .general
                } label: {
                    Label(
                        "通用对话（\(store.totalOpenGeneralCount)）",
                        systemImage: store.projectFilter == .general ? "checkmark" : "bubble.left.and.bubble.right"
                    )
                }

                if !store.filterableProjects.isEmpty {
                    Divider()
                    ForEach(store.filterableProjects, id: \.projectId) { proj in
                        let scope = ProjectFilterScope.project(runtimeId: proj.runtimeId, projectId: proj.projectId, name: proj.name)
                        Button {
                            PlumHaptics.selection()
                            store.projectFilter = scope
                        } label: {
                            let suffix = store.shouldShowDeviceNames ? " · \(proj.runtimeName)" : ""
                            Label(
                                "\(proj.name)\(suffix)（\(proj.openCount)）",
                                systemImage: store.projectFilter == scope ? "checkmark" : "folder"
                            )
                        }
                    }
                }
            } label: {
                HStack(spacing: 6) {
                    Text(store.projectFilter.displayTitle)
                        .font(.largeTitle.weight(.bold))
                        .foregroundStyle(PlumColors.textPrimary)
                        .lineLimit(1)
                    Image(systemName: "chevron.down.circle.fill")
                        .font(.title3)
                        .symbolRenderingMode(.hierarchical)
                        .foregroundStyle(PlumColors.textTertiary)
                }
            }
            .buttonStyle(.plain)

            if attentionCount > 0 || runningCount > 0 {
                HStack(spacing: 8) {
                    if attentionCount > 0 {
                        Text("\(attentionCount) 项待拍板")
                            .foregroundStyle(PlumColors.warning.text)
                    }
                    if attentionCount > 0 && runningCount > 0 {
                        Text("·").foregroundStyle(PlumColors.textTertiary)
                    }
                    if runningCount > 0 {
                        Text("\(runningCount) 个运行中")
                            .foregroundStyle(PlumColors.info.text)
                    }
                }
                .font(.footnote.weight(.medium))
                .monospacedDigit()
            }
        }
        .padding(.horizontal, 2)
    }

    // MARK: - Focal Layer: Single-Card Paged Attention Deck

    private func focusAttentionDeck(_ items: [FocusElicitationEntry]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("待你拍板")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(PlumColors.warning.text)
                Spacer()
                if items.count > 1 {
                    Text("\(min(focusDeckIndex + 1, items.count)) / \(items.count)")
                        .font(.caption.monospacedDigit().weight(.medium))
                        .foregroundStyle(PlumColors.textSecondary)
                }
            }
            .padding(.horizontal, 6)

            TabView(selection: $focusDeckIndex) {
                ForEach(Array(items.enumerated()), id: \.element.id) { idx, entry in
                    focusCard(entry)
                        .tag(idx)
                }
            }
            .tabViewStyle(.page(indexDisplayMode: .never))
            .frame(height: 174)
        }
    }

    private func focusCard(_ entry: FocusElicitationEntry) -> some View {
        let isBusy = resolvingElicitationId == entry.item.elicitationId
        let taskKey = RuntimeTaskKey(runtimeId: entry.runtimeId, projectId: entry.projectId, taskId: entry.item.taskId)

        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Image(systemName: entry.isHighRisk ? "exclamationmark.shield.fill" : "questionmark.bubble.fill")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(PlumColors.warning.raw)
                Text(entry.isHighRisk ? "需要授权确认" : "Agent 等你补充")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(PlumColors.textPrimary)
                Spacer()
                Text(PlumRelativeTime.short(epochMs: entry.item.requestedAt))
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(PlumColors.textTertiary)
            }

            Text(entry.item.message)
                .font(.system(.footnote, design: entry.isHighRisk ? .monospaced : .default))
                .foregroundStyle(PlumColors.textPrimary)
                .lineLimit(2)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .background(PlumColors.surfaceSunken, in: RoundedRectangle(cornerRadius: 10, style: .continuous))

            HStack(spacing: 8) {
                Text(store.shouldShowDeviceNames ? "\(entry.runtimeName) · \(entry.projectName)" : entry.projectName)
                    .font(.caption)
                    .foregroundStyle(PlumColors.textSecondary)
                    .lineLimit(1)
                Spacer()
            }

            HStack(spacing: 10) {
                if entry.isHighRisk && entry.item.fields.isEmpty {
                    Button {
                        Task { await quickResolveApproval(entry, accept: false) }
                    } label: {
                        Text("拒绝")
                            .font(.subheadline.weight(.semibold))
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 9)
                            .background(PlumColors.surfaceSunken, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                            .foregroundStyle(PlumColors.textPrimary)
                    }
                    .buttonStyle(.plain)
                    .disabled(isBusy)

                    Button {
                        Task { await quickResolveApproval(entry, accept: true) }
                    } label: {
                        HStack(spacing: 5) {
                            if isBusy {
                                ProgressView().tint(PlumColors.primaryForeground).scaleEffect(0.75)
                            } else if store.requireFaceIDForSensitiveActions {
                                Image(systemName: "faceid").font(.footnote)
                            }
                            Text("批准执行")
                                .font(.subheadline.weight(.semibold))
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 9)
                        .background(PlumColors.primary, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .foregroundStyle(PlumColors.primaryForeground)
                    }
                    .buttonStyle(.plain)
                    .disabled(isBusy)
                } else {
                    NavigationLink(value: AppRoute.taskChat(
                        key: taskKey,
                        projectName: entry.projectName,
                        isGeneral: entry.projectId == "__general__"
                    )) {
                        HStack(spacing: 5) {
                            Text("进入对话处理")
                                .font(.subheadline.weight(.semibold))
                            Image(systemName: "arrow.right")
                                .font(.caption.weight(.bold))
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 9)
                        .background(PlumColors.primary, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .foregroundStyle(PlumColors.primaryForeground)
                    }
                    .buttonStyle(.plain)
                }
            }
        }
        .padding(16)
        .background(PlumColors.surfacePaper, in: RoundedRectangle(cornerRadius: PlumRadius.groupedCard, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: PlumRadius.groupedCard, style: .continuous)
                .strokeBorder(PlumColors.warning.raw.opacity(0.32), lineWidth: 1)
        )
    }

    private func quickResolveApproval(_ entry: FocusElicitationEntry, accept: Bool) async {
        resolvingElicitationId = entry.item.elicitationId
        defer { resolvingElicitationId = nil }

        // Silent live verification prevents duplicate action if resolved on desktop
        if let live = try? await store.fetchElicitationStatus(runtimeId: entry.runtimeId, elicitationId: entry.item.elicitationId),
           live.status != "pending" {
            await store.refreshSnapshot(runtimeId: entry.runtimeId)
            store.showBanner("该请求已在电脑端处理完成", isError: false)
            return
        }

        if accept && store.requireFaceIDForSensitiveActions {
            let ok = await store.sessions.authenticateBiometrics(reason: "确认批准任务执行此操作")
            guard ok else {
                PlumHaptics.warning()
                return
            }
        }

        do {
            try await store.resolveElicitation(
                runtimeId: entry.runtimeId,
                projectId: entry.projectId,
                taskId: entry.item.taskId,
                runId: entry.item.runId,
                elicitationId: entry.item.elicitationId,
                action: accept ? "accept" : "decline",
                contentJSONData: accept ? Data("{}".utf8) : nil
            )
            if accept { PlumHaptics.success() } else { PlumHaptics.light() }
        } catch {
            PlumHaptics.error()
            store.showBanner(error.localizedDescription, isError: true)
        }
    }

    // MARK: - Pending Idempotent Write Strip (Only Shown on Unknown Network Drop)

    private func pendingOpsStrip(_ ops: [PendingWriteOperation]) -> some View {
        PlumInsetGroup {
            HStack(spacing: 10) {
                Image(systemName: "arrow.triangle.2.circlepath")
                    .font(.subheadline)
                    .foregroundStyle(PlumColors.warning.raw)
                VStack(alignment: .leading, spacing: 2) {
                    Text("\(ops.count) 项断网前操作待核实")
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(PlumColors.textPrimary)
                    Text(ops.first?.summary ?? "")
                        .font(.caption)
                        .foregroundStyle(PlumColors.textSecondary)
                        .lineLimit(1)
                }
                Spacer()
                Button("核实") {
                    PlumHaptics.selection()
                    Task {
                        for rid in Set(ops.map(\.runtimeId)) {
                            await store.reconcilePendingOps(runtimeId: rid)
                        }
                    }
                }
                .font(.footnote.weight(.semibold))
                .foregroundStyle(PlumColors.brand)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 12)
        }
    }

    // MARK: - Section 1: Running Tasks

    private func runningSection(_ entries: [UnifiedInboxEntry]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            PlumSectionHeader("正在推进", count: entries.count)
            PlumInsetGroup {
                VStack(spacing: 0) {
                    ForEach(Array(entries.enumerated()), id: \.element.id) { idx, entry in
                        NavigationLink(value: AppRoute.taskChat(
                            key: entry.key,
                            projectName: entry.projectName,
                            isGeneral: entry.key.projectId == "__general__"
                        )) {
                            TaskSummaryRow(
                                task: entry.task,
                                online: entry.isRuntimeOnline,
                                contextPrefix: runningContextPrefix(entry)
                            )
                        }
                        .buttonStyle(.plain)
                        .contextMenu {
                            taskContextMenu(
                                key: entry.key,
                                task: entry.task,
                                projectName: entry.projectName,
                                isGeneral: entry.key.projectId == "__general__"
                            )
                        }

                        if idx < entries.count - 1 {
                            Divider()
                                .overlay(PlumColors.hairline)
                                .padding(.leading, 46)
                        }
                    }
                }
            }
        }
    }

    private func runningContextPrefix(_ entry: UnifiedInboxEntry) -> String? {
        if store.shouldShowDeviceNames {
            return "\(entry.runtimeName) · \(entry.projectName)"
        }
        return entry.projectName
    }

    // MARK: - Section 2: Inset Grouped Project Sections

    @ViewBuilder
    private func projectGroupedSections(_ groups: [ProjectTaskGroup]) -> some View {
        let nonEmptyGroups = groups.filter { !$0.tasks.isEmpty }
        let quietGroups = groups.filter { $0.tasks.isEmpty }

        if nonEmptyGroups.isEmpty && quietGroups.isEmpty {
            PlumEmptyView(
                icon: "checkmark.circle",
                title: "当前没有进行中的任务",
                subtitle: "轻点底部输入胶囊，随时向开发电脑派发新的编码或调研任务。"
            )
        } else {
            ForEach(nonEmptyGroups) { group in
                projectGroupBlock(group)
            }

            if !quietGroups.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    PlumSectionHeader("空闲项目", count: quietGroups.count)
                    PlumInsetGroup {
                        VStack(spacing: 0) {
                            ForEach(Array(quietGroups.enumerated()), id: \.element.id) { idx, group in
                                NavigationLink(value: AppRoute.projectTasks(
                                    runtimeId: group.runtimeId,
                                    projectId: group.projectId,
                                    projectName: group.projectName,
                                    isGeneral: false
                                )) {
                                    HStack(spacing: 12) {
                                        Image(systemName: "folder")
                                            .font(.subheadline)
                                            .foregroundStyle(PlumColors.textTertiary)
                                            .frame(width: 20)
                                        Text(store.shouldShowDeviceNames ? "\(group.projectName) · \(group.runtimeName)" : group.projectName)
                                            .font(.subheadline.weight(.medium))
                                            .foregroundStyle(PlumColors.textPrimary)
                                            .lineLimit(1)
                                        Spacer()
                                        Image(systemName: "chevron.right")
                                            .font(.caption2.weight(.semibold))
                                            .foregroundStyle(PlumColors.textTertiary)
                                    }
                                    .padding(.horizontal, 14)
                                    .padding(.vertical, 13)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)

                                if idx < quietGroups.count - 1 {
                                    Divider().overlay(PlumColors.hairline).padding(.leading, 46)
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    private func projectGroupBlock(_ group: ProjectTaskGroup) -> some View {
        let previewLimit = store.projectFilter == .all ? 4 : 20
        let visibleTasks = Array(group.tasks.prefix(previewLimit))
        let hasMore = group.tasks.count > visibleTasks.count

        return VStack(alignment: .leading, spacing: 8) {
            PlumSectionHeader(
                store.shouldShowDeviceNames ? "\(group.projectName) · \(group.runtimeName)" : group.projectName,
                count: group.openCount,
                actionTitle: hasMore ? "全部" : nil
            ) {
                store.navigationPath.append(AppRoute.projectTasks(
                    runtimeId: group.runtimeId,
                    projectId: group.projectId,
                    projectName: group.projectName,
                    isGeneral: group.isGeneral
                ))
            }

            PlumInsetGroup {
                VStack(spacing: 0) {
                    ForEach(Array(visibleTasks.enumerated()), id: \.element.id) { idx, task in
                        let key = RuntimeTaskKey(runtimeId: group.runtimeId, projectId: group.projectId, taskId: task.id)
                        NavigationLink(value: AppRoute.taskChat(
                            key: key,
                            projectName: group.projectName,
                            isGeneral: group.isGeneral
                        )) {
                            TaskSummaryRow(task: task, online: group.isOnline, contextPrefix: nil)
                        }
                        .buttonStyle(.plain)
                        .contextMenu {
                            taskContextMenu(
                                key: key,
                                task: task,
                                projectName: group.projectName,
                                isGeneral: group.isGeneral
                            )
                        }

                        if idx < visibleTasks.count - 1 {
                            Divider()
                                .overlay(PlumColors.hairline)
                                .padding(.leading, 46)
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func generalExpandedSections(_ groups: [ProjectTaskGroup]) -> some View {
        if groups.allSatisfy({ $0.tasks.isEmpty }) {
            PlumEmptyView(
                icon: "bubble.left.and.bubble.right",
                title: "暂无通用对话",
                subtitle: "通用对话不绑定代码分支，可随时在对话中一键转入本地代码项目。"
            )
        } else {
            ForEach(groups.filter { !$0.tasks.isEmpty }) { group in
                projectGroupBlock(group)
            }
        }
    }

    // MARK: - Section 3: Secondary Progressive Disclosure (General + Drafts)

    private var secondaryDisclosureGroup: some View {
        let showGeneralRow = store.projectFilter == .all && !store.generalGroups.isEmpty
        let showDraftsRow = !store.localDrafts.isEmpty

        return Group {
            if showGeneralRow || showDraftsRow {
                PlumInsetGroup {
                    VStack(spacing: 0) {
                        if showGeneralRow, let firstGeneral = store.generalGroups.first {
                            NavigationLink(value: AppRoute.projectTasks(
                                runtimeId: firstGeneral.runtimeId,
                                projectId: "__general__",
                                projectName: "通用对话",
                                isGeneral: true
                            )) {
                                HStack(spacing: 12) {
                                    Image(systemName: "bubble.left.and.bubble.right")
                                        .font(.subheadline)
                                        .foregroundStyle(PlumColors.brand)
                                        .frame(width: 20)
                                    Text("通用对话")
                                        .font(.subheadline.weight(.medium))
                                        .foregroundStyle(PlumColors.textPrimary)
                                    Spacer()
                                    if store.totalOpenGeneralCount > 0 {
                                        Text("\(store.totalOpenGeneralCount)")
                                            .font(.subheadline.monospacedDigit())
                                            .foregroundStyle(PlumColors.textSecondary)
                                    }
                                    Image(systemName: "chevron.right")
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(PlumColors.textTertiary)
                                }
                                .padding(.horizontal, 14)
                                .padding(.vertical, 14)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                        }

                        if showGeneralRow && showDraftsRow {
                            Divider().overlay(PlumColors.hairline).padding(.leading, 46)
                        }

                        if showDraftsRow {
                            NavigationLink(value: AppRoute.draftsInbox) {
                                HStack(spacing: 12) {
                                    Image(systemName: "square.and.pencil")
                                        .font(.subheadline)
                                        .foregroundStyle(PlumColors.textSecondary)
                                        .frame(width: 20)
                                    Text("本机待确认草稿")
                                        .font(.subheadline.weight(.medium))
                                        .foregroundStyle(PlumColors.textPrimary)
                                    Spacer()
                                    Text("\(store.localDrafts.count)")
                                        .font(.subheadline.monospacedDigit())
                                        .foregroundStyle(PlumColors.textSecondary)
                                    Image(systemName: "chevron.right")
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(PlumColors.textTertiary)
                                }
                                .padding(.horizontal, 14)
                                .padding(.vertical, 14)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
            }
        }
    }

    // MARK: - Floating Liquid Glass Bottom Control Dock (Search + Quick Compose)

    private var floatingControlDock: some View {
        GlassEffectContainer(spacing: 12) {
            HStack(spacing: 10) {
                Button {
                    PlumHaptics.selection()
                    store.showSearchSheet = true
                } label: {
                    Image(systemName: "magnifyingglass")
                        .font(.body.weight(.medium))
                        .foregroundStyle(PlumColors.textPrimary)
                        .frame(width: 48, height: 48)
                }
                .buttonStyle(.plain)
                .glassEffect(.regular.interactive(), in: .circle)
                .matchedTransitionSource(id: "search-dock", in: zoomNamespace)
                .accessibilityLabel("搜索任务与项目")

                HStack(spacing: 10) {
                    Button {
                        PlumHaptics.soft()
                        store.openQuickCompose(autoVoice: false)
                    } label: {
                        HStack(spacing: 8) {
                            Image(systemName: "sparkle")
                                .font(.footnote.weight(.semibold))
                                .foregroundStyle(PlumColors.brand)
                            Text("发一条新任务…")
                                .font(.subheadline)
                                .foregroundStyle(PlumColors.textSecondary)
                            Spacer()
                        }
                        .frame(maxWidth: .infinity, minHeight: 48)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)

                    Button {
                        PlumHaptics.soft()
                        store.openQuickCompose(autoVoice: true)
                    } label: {
                        Image(systemName: "mic.fill")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(PlumColors.textPrimary)
                            .frame(width: 34, height: 34)
                            .background(PlumColors.neutralAccent, in: Circle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("语音口述新任务")
                }
                .padding(.leading, 16)
                .padding(.trailing, 8)
                .glassEffect(.regular.interactive(), in: .capsule)
                .matchedTransitionSource(id: "quick-compose-dock", in: zoomNamespace)
            }
        }
        .padding(.horizontal, PlumSpacing.lg)
        .padding(.bottom, 10)
    }

    // MARK: - Context Menu & First-Launch Empty State

    @ViewBuilder
    private func taskContextMenu(key: RuntimeTaskKey, task: MobileTaskSummary, projectName: String, isGeneral: Bool) -> some View {
        Button {
            store.navigationPath.append(AppRoute.taskChat(key: key, projectName: projectName, isGeneral: isGeneral))
        } label: {
            Label("进入对话", systemImage: "bubble.left")
        }

        if task.derivedStatus.requiresAttention {
            Button {
                Task {
                    try? await store.dismissAttention(key: key)
                    PlumHaptics.light()
                }
            } label: {
                Label("暂不提醒", systemImage: "bell.slash")
            }
        }

        if task.isRunning {
            Button(role: .destructive) {
                Task {
                    try? await store.stopRun(key: key)
                    PlumHaptics.warning()
                }
            } label: {
                Label("停止运行", systemImage: "stop.circle")
            }
        }

        if task.status == "open" {
            Button(role: .destructive) {
                Task {
                    try? await store.closeTask(key: key)
                    PlumHaptics.light()
                }
            } label: {
                Label("结束任务", systemImage: "archivebox")
            }
        }
    }

    private var unpairedWelcomeView: some View {
        VStack(spacing: 0) {
            Spacer()
            VStack(spacing: 18) {
                Image("BrandLogo")
                    .resizable()
                    .scaledToFit()
                    .frame(width: 72, height: 72)
                    .clipShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
                    .shadow(color: .black.opacity(0.18), radius: 10, y: 4)

                VStack(spacing: 8) {
                    Text("Mangosteen")
                        .font(.largeTitle.weight(.bold))
                        .foregroundStyle(PlumColors.textPrimary)
                    Text("端到端加密的移动端任务控制面。\n随时审批、审阅 Diff、追问与确认交付。")
                        .font(.subheadline)
                        .foregroundStyle(PlumColors.textSecondary)
                        .multilineTextAlignment(.center)
                        .lineSpacing(3)
                }

                VStack(spacing: 12) {
                    PlumPrimaryButton("扫码配对开发电脑", systemImage: "qrcode.viewfinder") {
                        store.showPairingSheet = true
                    }
                    .frame(maxWidth: 260)

                    if !store.localDrafts.isEmpty {
                        Button {
                            store.navigationPath.append(AppRoute.draftsInbox)
                        } label: {
                            Text("查看本机草稿（\(store.localDrafts.count)）")
                                .font(.footnote.weight(.medium))
                                .foregroundStyle(PlumColors.brand)
                        }
                        .padding(.top, 4)
                    }
                }
                .padding(.top, 8)
            }
            .padding(.horizontal, 28)
            Spacer()
            Text("在电脑端运行 mgs mobile pair 获取一次性配对二维码")
                .font(.caption)
                .foregroundStyle(PlumColors.textTertiary)
                .padding(.bottom, 28)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func floatingBanner(message: String, isError: Bool) -> some View {
        HStack(spacing: 8) {
            Image(systemName: isError ? "exclamationmark.circle.fill" : "checkmark.circle.fill")
                .foregroundStyle(isError ? PlumColors.danger.raw : PlumColors.success.raw)
            Text(message)
                .font(.footnote.weight(.medium))
                .foregroundStyle(PlumColors.textPrimary)
                .lineLimit(2)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .glassEffect(.regular, in: .capsule)
        .padding(.horizontal, 20)
        .padding(.top, 6)
    }

    // MARK: - Route Destination Switch

    @ViewBuilder
    private func routeDestination(_ route: AppRoute) -> some View {
        switch route {
        case .projectTasks(let runtimeId, let projectId, let projectName, let isGeneral):
            ProjectTasksView(
                store: store,
                runtimeId: runtimeId,
                projectId: projectId,
                projectName: projectName,
                isGeneral: isGeneral
            )
        case .taskChat(let key, let projectName, let isGeneral):
            TaskChatView(store: store, key: key, projectName: projectName, isGeneral: isGeneral)
        case .deviceDetail(let runtimeId):
            DeviceDetailView(store: store, runtimeId: runtimeId)
        case .deviceOffline(let runtimeId):
            DeviceOfflineView(store: store, runtimeId: runtimeId)
        case .deviceRevoked(let runtimeId, let reason):
            DeviceRevokedView(store: store, runtimeId: runtimeId, reason: reason)
        case .draftsInbox:
            DraftsInboxView(store: store)
        }
    }
}

/// Strict 2-line / 3-visual-unit task row (zero tag clutter).
struct TaskSummaryRow: View {
    let task: MobileTaskSummary
    let online: Bool
    let contextPrefix: String?

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            PlumStatusAnchor(anchorKind)
                .padding(.top, 2)

            VStack(alignment: .leading, spacing: 4) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(task.title)
                        .font(.body.weight(.medium))
                        .foregroundStyle(PlumColors.textPrimary)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    Text(PlumRelativeTime.short(epochMs: task.updatedAt))
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(PlumColors.textTertiary)
                }

                Text(primarySubtitle)
                    .font(.footnote)
                    .foregroundStyle(subtitleColor)
                    .lineLimit(1)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .contentShape(Rectangle())
    }

    private var anchorKind: PlumStatusAnchor.Kind {
        if !online { return .offline }
        if task.isRunning || task.derivedStatus == .running { return .running }
        switch task.derivedStatus {
        case .needsAttention: return .attention
        case .checksFailed: return .checksFailed
        case .reviewConcern: return .reviewConcern
        case .readyToDeliver: return .readyToDeliver
        case .running: return .running
        case .idle: return .idle
        case .closed: return .closed
        }
    }

    private var primarySubtitle: String {
        var parts: [String] = []
        if let prefix = contextPrefix, !prefix.isEmpty {
            parts.append(prefix)
        }
        if !online {
            parts.append("离线缓存")
        } else if let reason = task.attentionReason, !reason.isEmpty {
            parts.append(reason)
        } else {
            switch task.derivedStatus {
            case .running: parts.append("后台执行中")
            case .needsAttention: parts.append("待确认")
            case .checksFailed: parts.append("检查未通过")
            case .reviewConcern: parts.append("有审查建议")
            case .readyToDeliver: parts.append("可交付")
            case .idle: break
            case .closed: parts.append("已结束")
            }
        }
        if let diff = task.diffStats, diff.filesChanged > 0 {
            parts.append("+\(diff.additions) -\(diff.deletions)")
        } else if parts.isEmpty, let branch = task.branch, !branch.isEmpty {
            parts.append(branch)
        }
        return parts.isEmpty ? "等待指示" : parts.joined(separator: " · ")
    }

    private var subtitleColor: Color {
        guard online else { return PlumColors.textTertiary }
        switch task.derivedStatus {
        case .checksFailed: return PlumColors.danger.text
        case .needsAttention, .reviewConcern: return PlumColors.warning.text
        case .readyToDeliver: return PlumColors.success.text
        case .running: return PlumColors.info.text
        case .idle, .closed: return PlumColors.textSecondary
        }
    }
}
