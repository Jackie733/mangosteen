import Foundation
import MangosteenDesignSystem
import MangosteenProtocol
import MangosteenStore
import MangosteenTransport
import Observation
import SwiftUI

// MARK: - Auxiliary Mobile v1 Response Models

public struct ScratchFileEntry: Codable, Sendable, Equatable, Identifiable {
    public var id: String { path }
    public let path: String
    public let name: String?
    public let size: Int?
}

public struct ScratchFilesResponse: Codable, Sendable, Equatable {
    public let files: [ScratchFileEntry]
}

public struct ScratchFileContentResponse: Codable, Sendable, Equatable {
    public let content: String?
    public let truncated: Bool?
}

public struct TaskFilesListResponse: Codable, Sendable, Equatable {
    public let files: [String]
}

public struct PromoteTaskResponse: Codable, Sendable, Equatable {
    public let projectId: String
    public let projectName: String
    public let detail: TaskDetail
}

public struct TaskChecksRunResponse: Codable, Sendable, Equatable {
    public let snapshot: TaskChecksSnapshot
    public let detail: TaskDetail
}

public struct DeliveryActionResponse: Codable, Sendable, Equatable {
    public let detail: TaskDetail
}

// MARK: - Focus & Grouped Home Models

public struct FocusElicitationEntry: Identifiable, Sendable, Equatable {
    public var id: String { "\(runtimeId)::\(item.elicitationId)" }
    public let runtimeId: String
    public let runtimeName: String
    public let projectId: String
    public let projectName: String
    public let item: PendingElicitationItem

    public var isHighRisk: Bool {
        ElicitationHelper.classifyRisk(item) == .highRisk
    }
}

public struct ProjectTaskGroup: Identifiable, Sendable, Equatable {
    public var id: String { "\(runtimeId)::\(projectId)" }
    public let runtimeId: String
    public let runtimeName: String
    public let projectId: String
    public let projectName: String
    public let isGeneral: Bool
    public let isOnline: Bool
    public let openCount: Int
    public let attentionCount: Int
    public let runningCount: Int
    public let tasks: [MobileTaskSummary]
}

public enum ProjectFilterScope: Hashable, Sendable {
    case all
    case general
    case project(runtimeId: String, projectId: String, name: String)

    public var displayTitle: String {
        switch self {
        case .all: return "全部任务"
        case .general: return "通用对话"
        case .project(_, _, let name): return name
        }
    }
}

public enum AppRoute: Hashable {
    case projectTasks(runtimeId: String, projectId: String, projectName: String, isGeneral: Bool)
    case taskChat(key: RuntimeTaskKey, projectName: String, isGeneral: Bool)
    case deviceDetail(runtimeId: String)
    case deviceOffline(runtimeId: String)
    case deviceRevoked(runtimeId: String, reason: String)
    case draftsInbox
}

/// Low-frequency workspace store owning snapshots, grouped project views, focus attention deck,
/// local drafts, idempotency reconciliation, user preferences, navigation, and typed `/v1` RPCs.
@MainActor
@Observable
final class WorkspaceStore {
    let sessions = SessionCoordinator()
    let streams = ActiveStreamStore()

    // Navigation & active sheets (Option A: Zero-Tab Unified Home)
    var navigationPath = NavigationPath()
    var selectedRuntimeId: String? = nil // nil = All Devices
    var projectFilter: ProjectFilterScope = .all

    // Sheet triggers
    var showDeviceSwitcher = false
    var showSettingsSheet = false
    var showPairingSheet = false
    var activePairingInvite: ParsedPairingURI? = nil
    var showQuickCompose = false
    var composePrefillPrompt = ""
    var composePrefillRuntimeId: String? = nil
    var composePrefillProjectId: String? = nil
    var composeAutoStartVoice = false
    var showSearchSheet = false

    // Domain snapshots & caches
    var snapshotsByRuntime: [String: MobileSnapshotResponse] = [:]
    var taskDetailsByKey: [RuntimeTaskKey: TaskDetailResponse] = [:]
    var taskDetailRevisionByKey: [RuntimeTaskKey: Int] = [:]
    var localDrafts: [LocalDraftRecord] = []
    var pendingOps: [PendingWriteOperation] = []

    // Minimal ephemeral status banner (only for errors / irreversible results — zero routine toasts!)
    var alertBanner: (message: String, isError: Bool)? = nil
    var isVerifyingDeepLink = false

    // Preferences
    var themeMode: PlumThemeMode {
        didSet { UserDefaults.standard.set(themeMode.rawValue, forKey: "mgs.theme.mode") }
    }
    var requireFaceIDOnOpen: Bool {
        didSet { UserDefaults.standard.set(requireFaceIDOnOpen, forKey: "mgs.faceid.open") }
    }
    var requireFaceIDForSensitiveActions: Bool {
        didSet { UserDefaults.standard.set(requireFaceIDForSensitiveActions, forKey: "mgs.faceid.sensitive") }
    }
    var cacheRecentConversations: Bool {
        didSet { UserDefaults.standard.set(cacheRecentConversations, forKey: "mgs.cache.conversations") }
    }
    var isLocked = false

    @ObservationIgnored private var localDB: LocalDatabase?

    init() {
        let savedTheme = UserDefaults.standard.string(forKey: "mgs.theme.mode") ?? PlumThemeMode.system.rawValue
        self.themeMode = PlumThemeMode(rawValue: savedTheme) ?? .system
        self.requireFaceIDOnOpen = UserDefaults.standard.object(forKey: "mgs.faceid.open") as? Bool ?? false
        self.requireFaceIDForSensitiveActions = UserDefaults.standard.object(forKey: "mgs.faceid.sensitive") as? Bool ?? true
        self.cacheRecentConversations = UserDefaults.standard.object(forKey: "mgs.cache.conversations") as? Bool ?? false
        if self.requireFaceIDOnOpen {
            self.isLocked = true
        }

        wireSessionCallbacks()
        setupLocalDatabase()
    }

    private func wireSessionCallbacks() {
        sessions.onConnected = { [weak self] runtimeId in
            guard let self else { return (nil, nil) }
            await self.refreshSnapshot(runtimeId: runtimeId)
            await self.reconcilePendingOps(runtimeId: runtimeId)
            let snap = self.snapshotsByRuntime[runtimeId]
            return (snap?.instanceNonce, snap?.currentSeq)
        }
        sessions.onEvent = { [weak self] runtimeId, event in
            guard let self else { return }
            await self.handleIncomingEvent(runtimeId: runtimeId, event: event)
        }
        sessions.onRevoked = { [weak self] runtimeId, reason in
            guard let self else { return }
            self.handleRevoked(runtimeId: runtimeId, reason: reason)
        }
    }

    private func setupLocalDatabase() {
        let baseDir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        let dbUrl = baseDir.appendingPathComponent("Mangosteen/local.sqlite")
        if let db = try? LocalDatabase(fileURL: dbUrl) {
            self.localDB = db
            Task { await loadInitialLocalState(db: db) }
        }
    }

    private func loadInitialLocalState(db: LocalDatabase) async {
        let cachedSnaps = await db.loadAllSnapshots()
        for (rid, snap) in cachedSnaps where snapshotsByRuntime[rid] == nil {
            snapshotsByRuntime[rid] = snap
        }
        await migrateQuickIntentDrafts(db: db)
        self.localDrafts = await db.loadAllDrafts()
        self.pendingOps = await db.loadPendingOps()
        persistAttentionSummaryForIntents()
    }

    func syncQuickIntentDrafts() {
        guard let db = localDB else { return }
        Task {
            await migrateQuickIntentDrafts(db: db)
            self.localDrafts = await db.loadAllDrafts()
        }
    }

    private func migrateQuickIntentDrafts(db: LocalDatabase) async {
        let quickDrafts = UserDefaults.standard.stringArray(forKey: "mgs.local.drafts") ?? []
        guard !quickDrafts.isEmpty else { return }
        for (idx, text) in quickDrafts.enumerated() {
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { continue }
            let id = "quick-\(Int(Date().timeIntervalSince1970 * 1000))-\(idx)"
            try? await db.saveDraft(runtimeId: "_quick_", projectId: "_quick_", taskId: id, text: trimmed)
        }
        UserDefaults.standard.removeObject(forKey: "mgs.local.drafts")
    }

    // MARK: - Scoped Derived Views (Option A Unified Home)

    var visibleRuntimes: [PairedRuntimeRecord] {
        if let rid = selectedRuntimeId {
            return sessions.pairedRuntimes.filter { $0.runtimeId == rid }
        }
        return sessions.pairedRuntimes
    }

    /// Suppress device name clutter when user has only 1 paired host or filtered to a single host.
    var shouldShowDeviceNames: Bool {
        selectedRuntimeId == nil && sessions.pairedRuntimes.count > 1
    }

    /// Focus Deck items: live pending elicitations across visible online runtimes.
    var focusElicitations: [FocusElicitationEntry] {
        var list: [FocusElicitationEntry] = []
        for rt in visibleRuntimes {
            guard sessions.isOnline(rt.runtimeId),
                  let items = snapshotsByRuntime[rt.runtimeId]?.pendingElicitations else { continue }
            for item in items {
                let pid = item.projectId ?? "__general__"
                if !matchesProjectFilter(runtimeId: rt.runtimeId, projectId: pid) { continue }
                list.append(FocusElicitationEntry(
                    runtimeId: rt.runtimeId,
                    runtimeName: rt.displayName,
                    projectId: pid,
                    projectName: projectName(runtimeId: rt.runtimeId, projectId: pid),
                    item: item
                ))
            }
        }
        return list.sorted { $0.item.requestedAt > $1.item.requestedAt }
    }

    /// Merged cross-device inbox scoped by selected runtime & project filter.
    var scopedInbox: (attention: [UnifiedInboxEntry], running: [UnifiedInboxEntry], onlineBadgeCount: Int) {
        var entries: [UnifiedInboxEntry] = []
        for rt in visibleRuntimes {
            guard let snap = snapshotsByRuntime[rt.runtimeId] else { continue }
            let online = sessions.isOnline(rt.runtimeId)
            for item in snap.inbox.attention + snap.inbox.running {
                if !matchesProjectFilter(runtimeId: rt.runtimeId, projectId: item.projectId) { continue }
                entries.append(UnifiedInboxEntry(
                    key: RuntimeTaskKey(runtimeId: rt.runtimeId, projectId: item.projectId, taskId: item.task.id),
                    runtimeName: rt.displayName,
                    projectName: item.projectName,
                    task: item.task,
                    derivedStatus: item.derivedStatus,
                    isRunning: item.isRunning,
                    isRuntimeOnline: online
                ))
            }
        }
        return mergeCrossDeviceInbox(entries: entries)
    }

    /// Active code project groups for Inset Grouped sections on the Unified Home.
    var projectGroups: [ProjectTaskGroup] {
        var groups: [ProjectTaskGroup] = []
        for rt in visibleRuntimes {
            guard let snap = snapshotsByRuntime[rt.runtimeId] else { continue }
            let online = sessions.isOnline(rt.runtimeId)
            for proj in snap.projects {
                if !matchesProjectFilter(runtimeId: rt.runtimeId, projectId: proj.id) { continue }
                let tasks = (proj.openTasks ?? []).sorted { lhs, rhs in
                    if lhs.derivedStatus.attentionPriority != rhs.derivedStatus.attentionPriority {
                        return lhs.derivedStatus.attentionPriority < rhs.derivedStatus.attentionPriority
                    }
                    return lhs.updatedAt > rhs.updatedAt
                }
                groups.append(ProjectTaskGroup(
                    runtimeId: rt.runtimeId,
                    runtimeName: rt.displayName,
                    projectId: proj.id,
                    projectName: proj.name,
                    isGeneral: false,
                    isOnline: online,
                    openCount: proj.openCount,
                    attentionCount: proj.attentionCount,
                    runningCount: proj.runningCount,
                    tasks: tasks
                ))
            }
        }
        return groups.sorted { lhs, rhs in
            if lhs.attentionCount != rhs.attentionCount { return lhs.attentionCount > rhs.attentionCount }
            if lhs.runningCount != rhs.runningCount { return lhs.runningCount > rhs.runningCount }
            let lTime = lhs.tasks.first?.updatedAt ?? 0
            let rTime = rhs.tasks.first?.updatedAt ?? 0
            if lTime != rTime { return lTime > rTime }
            return lhs.projectName.localizedCaseInsensitiveCompare(rhs.projectName) == .orderedAscending
        }
    }

    /// General workspace groups (shown inline when `.general` selected, or as compact disclosure entry on Home).
    var generalGroups: [ProjectTaskGroup] {
        var groups: [ProjectTaskGroup] = []
        for rt in visibleRuntimes {
            guard let general = snapshotsByRuntime[rt.runtimeId]?.generalWorkspace else { continue }
            let online = sessions.isOnline(rt.runtimeId)
            let tasks = (general.openTasks ?? []).sorted { $0.updatedAt > $1.updatedAt }
            groups.append(ProjectTaskGroup(
                runtimeId: rt.runtimeId,
                runtimeName: rt.displayName,
                projectId: "__general__",
                projectName: "通用对话",
                isGeneral: true,
                isOnline: online,
                openCount: general.openCount,
                attentionCount: general.attentionCount,
                runningCount: general.runningCount,
                tasks: tasks
            ))
        }
        return groups
    }

    /// All selectable projects for the Large Title scope menu.
    var filterableProjects: [(runtimeId: String, runtimeName: String, projectId: String, name: String, openCount: Int)] {
        var out: [(String, String, String, String, Int)] = []
        for rt in visibleRuntimes {
            guard let snap = snapshotsByRuntime[rt.runtimeId] else { continue }
            for proj in snap.projects {
                out.append((rt.runtimeId, rt.displayName, proj.id, proj.name, proj.openCount))
            }
        }
        return out
    }

    var totalOpenGeneralCount: Int {
        generalGroups.reduce(0) { $0 + $1.openCount }
    }

    func matchesProjectFilter(runtimeId: String, projectId: String) -> Bool {
        switch projectFilter {
        case .all:
            return true
        case .general:
            return projectId == "__general__"
        case .project(let rid, let pid, _):
            return rid == runtimeId && pid == projectId
        }
    }

    func pendingElicitation(for key: RuntimeTaskKey) -> PendingElicitationItem? {
        snapshotsByRuntime[key.runtimeId]?.pendingElicitations?.first { $0.taskId == key.taskId }
    }

    func projectName(runtimeId: String, projectId: String) -> String {
        if projectId == "__general__" { return "通用对话" }
        return snapshotsByRuntime[runtimeId]?.projects.first(where: { $0.id == projectId })?.name ?? projectId
    }

    func openQuickCompose(prompt: String = "", runtimeId: String? = nil, projectId: String? = nil, autoVoice: Bool = false) {
        composePrefillPrompt = prompt
        if let runtimeId {
            composePrefillRuntimeId = runtimeId
        } else if let selectedRuntimeId {
            composePrefillRuntimeId = selectedRuntimeId
        } else {
            composePrefillRuntimeId = sessions.pairedRuntimes.first(where: { sessions.isOnline($0.runtimeId) })?.runtimeId
                ?? sessions.pairedRuntimes.first?.runtimeId
        }

        if let projectId {
            composePrefillProjectId = projectId
        } else {
            switch projectFilter {
            case .general:
                composePrefillProjectId = "__general__"
            case .project(let rid, let pid, _):
                composePrefillRuntimeId = rid
                composePrefillProjectId = pid
            case .all:
                composePrefillProjectId = nil
            }
        }

        composeAutoStartVoice = autoVoice
        showQuickCompose = true
    }

    // MARK: - Event Handling (Isolated High-Freq vs Low-Freq)

    private func handleIncomingEvent(runtimeId: String, event: TransportIncomingEvent) async {
        switch event {
        case .caughtUp:
            break
        case .authRevoked(let reason):
            handleRevoked(runtimeId: runtimeId, reason: reason)
        case .resyncRequired:
            await refreshSnapshot(runtimeId: runtimeId)
            bumpAllTasks(for: runtimeId)
        case .event(_, _, let rawJSON):
            guard let obj = try? JSONSerialization.jsonObject(with: rawJSON) as? [String: Any],
                  let type = obj["type"] as? String else {
                await refreshSnapshot(runtimeId: runtimeId)
                return
            }

            switch type {
            case "run.delta":
                // Routed EXCLUSIVELY to ActiveStreamStore — Home screen never re-renders!
                guard let runId = obj["runId"] as? String, let text = obj["text"] as? String else { return }
                let kind = (obj["kind"] as? String) ?? "text"
                streams.appendDelta(runId: runId, kind: kind, text: text)

            case "run.trace":
                guard let runId = obj["runId"] as? String else { return }
                let traceObj = (obj["event"] as? [String: Any]) ?? obj
                let toolName = (traceObj["toolName"] as? String) ?? (traceObj["type"] as? String) ?? "step"
                let summary = (traceObj["summary"] as? String) ?? (traceObj["text"] as? String) ?? toolName
                let isErr = (traceObj["isError"] as? Bool) ?? false
                let entryId = "\(runId)-\(traceObj["seq"] ?? UUID().uuidString)"
                streams.appendTrace(runId: runId, entry: LiveTraceEntry(
                    id: entryId,
                    toolName: toolName,
                    summary: summary,
                    isError: isErr,
                    at: Date().timeIntervalSince1970 * 1000
                ))

            case "pipeline.phase":
                if let pid = obj["projectId"] as? String, let tid = obj["taskId"] as? String {
                    let key = RuntimeTaskKey(runtimeId: runtimeId, projectId: pid, taskId: tid)
                    let phase = obj["phase"] as? String
                    streams.setPipelinePhase(
                        key: key,
                        phase: phase.map {
                            PipelinePhaseInfo(
                                phase: $0,
                                checkName: obj["checkName"] as? String,
                                startedAt: obj["startedAt"] as? Double
                            )
                        }
                    )
                }

            case "run.ended":
                let runId = obj["runId"] as? String
                var key: RuntimeTaskKey?
                if let pid = obj["projectId"] as? String, let tid = obj["taskId"] as? String {
                    key = RuntimeTaskKey(runtimeId: runtimeId, projectId: pid, taskId: tid)
                    taskDetailRevisionByKey[key!, default: 0] += 1
                }
                streams.clearRun(runId: runId, taskKey: key)
                await refreshSnapshot(runtimeId: runtimeId)

            case "run.started", "task.updated", "elicitation.pending", "elicitation.resolved":
                if let pid = obj["projectId"] as? String, let tid = obj["taskId"] as? String {
                    let key = RuntimeTaskKey(runtimeId: runtimeId, projectId: pid, taskId: tid)
                    taskDetailRevisionByKey[key, default: 0] += 1
                } else {
                    bumpAllTasks(for: runtimeId)
                }
                await refreshSnapshot(runtimeId: runtimeId)

            default:
                await refreshSnapshot(runtimeId: runtimeId)
            }
        }
    }

    private func bumpAllTasks(for runtimeId: String) {
        for key in taskDetailsByKey.keys where key.runtimeId == runtimeId {
            taskDetailRevisionByKey[key, default: 0] += 1
        }
    }

    func refreshSnapshot(runtimeId: String) async {
        guard let tx = try? sessions.transport(for: runtimeId) else { return }
        do {
            let snap: MobileSnapshotResponse = try await tx.request(
                MobileRPCRequest(method: "GET", path: "/v1/snapshot")
            )
            snapshotsByRuntime[runtimeId] = snap
            if let db = localDB {
                try? await db.saveSnapshot(snap)
            }
            sessions.updateSyncedPolicy(runtimeId: runtimeId, policy: snap.client.policy)
            persistAttentionSummaryForIntents()
        } catch {
            // Preserve last cached snapshot on transient error, but surface error if never synced.
            print("[WorkspaceStore] refreshSnapshot(\(runtimeId)) failed: \(error)")
            if snapshotsByRuntime[runtimeId] == nil {
                showBanner("同步工作区失败：\(error.localizedDescription)", isError: true)
            }
        }
    }

    func refreshAllOnlineSnapshots() async {
        for rt in sessions.pairedRuntimes where sessions.isOnline(rt.runtimeId) {
            await refreshSnapshot(runtimeId: rt.runtimeId)
        }
    }

    private func persistAttentionSummaryForIntents() {
        let attentionCount = focusElicitations.count + scopedInbox.onlineBadgeCount
        let runningCount = scopedInbox.running.count
        UserDefaults.standard.set(attentionCount, forKey: "mgs.intent.attentionCount")
        UserDefaults.standard.set(runningCount, forKey: "mgs.intent.runningCount")
    }

    // MARK: - Device & Cache Management

    func addPairedRuntime(_ record: PairedRuntimeRecord) {
        sessions.upsertRuntime(record, connect: true)
        PlumHaptics.success()
        showBanner("已配对 \(record.displayName)", isError: false)
    }

    func removePairedRuntime(runtimeId: String) {
        sessions.removeRuntime(runtimeId: runtimeId)
        streams.clearRuntime(runtimeId)
        snapshotsByRuntime.removeValue(forKey: runtimeId)
        taskDetailsByKey = taskDetailsByKey.filter { $0.key.runtimeId != runtimeId }
        localDrafts.removeAll { $0.runtimeId == runtimeId }
        pendingOps.removeAll { $0.runtimeId == runtimeId }
        if selectedRuntimeId == runtimeId {
            selectedRuntimeId = nil
        }
        if case .project(let rid, _, _) = projectFilter, rid == runtimeId {
            projectFilter = .all
        }
        if let db = localDB {
            Task { try? await db.wipeRuntime(runtimeId) }
        }
    }

    func clearCachePreservingDrafts() {
        snapshotsByRuntime.removeAll()
        taskDetailsByKey.removeAll()
        if let db = localDB {
            Task { try? await db.clearCachePreservingDrafts() }
        }
        showBanner("已清除本地缓存（草稿与配对设备已保留）", isError: false)
    }

    private func handleRevoked(runtimeId: String, reason: String) {
        snapshotsByRuntime.removeValue(forKey: runtimeId)
        taskDetailsByKey = taskDetailsByKey.filter { $0.key.runtimeId != runtimeId }
        streams.clearRuntime(runtimeId)
        if let db = localDB {
            Task { try? await db.wipeRuntime(runtimeId) }
        }
        showBanner("电脑已撤销此 iPhone 的访问权限", isError: true)
    }

    // MARK: - Local Drafts & Pending Idempotent Ops

    func draftText(for key: RuntimeTaskKey) -> String {
        localDrafts.first {
            $0.runtimeId == key.runtimeId && $0.projectId == key.projectId && $0.taskId == key.taskId
        }?.text ?? ""
    }

    func saveDraft(runtimeId: String, projectId: String, taskId: String, text: String) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        localDrafts.removeAll { $0.runtimeId == runtimeId && $0.projectId == projectId && $0.taskId == taskId }
        if !trimmed.isEmpty {
            localDrafts.insert(LocalDraftRecord(runtimeId: runtimeId, projectId: projectId, taskId: taskId, text: text), at: 0)
        }
        if let db = localDB {
            Task { try? await db.saveDraft(runtimeId: runtimeId, projectId: projectId, taskId: taskId, text: text) }
        }
    }

    func deleteDraft(_ draft: LocalDraftRecord) {
        localDrafts.removeAll { $0.scopeKey == draft.scopeKey }
        if let db = localDB {
            Task { try? await db.deleteDraft(runtimeId: draft.runtimeId, projectId: draft.projectId, taskId: draft.taskId) }
        }
    }

    func saveQuickDraft(_ text: String) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let id = "quick-\(Int(Date().timeIntervalSince1970 * 1000))"
        saveDraft(runtimeId: "_quick_", projectId: "_quick_", taskId: id, text: trimmed)
    }

    private func recordPendingOp(_ op: PendingWriteOperation) {
        pendingOps.removeAll { $0.idempotencyKey == op.idempotencyKey }
        pendingOps.insert(op, at: 0)
        if let db = localDB {
            Task { try? await db.savePendingOp(op) }
        }
    }

    func clearPendingOp(idempotencyKey: String) {
        pendingOps.removeAll { $0.idempotencyKey == idempotencyKey }
        if let db = localDB {
            Task { try? await db.removePendingOp(idempotencyKey: idempotencyKey) }
        }
    }

    func reconcilePendingOps(runtimeId: String) async {
        guard let tx = try? sessions.transport(for: runtimeId) else { return }
        let targets = pendingOps.filter { $0.runtimeId == runtimeId && $0.state != .confirmed }
        for op in targets {
            do {
                let res: IdempotencyLookupResponse = try await tx.request(
                    MobileRPCRequest(method: "GET", path: "/v1/idempotency/\(op.idempotencyKey)")
                )
                if res.found && res.state == "completed" {
                    clearPendingOp(idempotencyKey: op.idempotencyKey)
                    showBanner("已核实：\(op.summary) 已在电脑端生效", isError: false)
                }
            } catch {
                // Retain `.unknown` until user manually checks or dismisses.
            }
        }
    }

    // MARK: - Deep Links

    func handleIncomingURL(_ url: URL) {
        guard let deepLink = MobileDeepLink.parse(url) else { return }
        switch deepLink {
        case .pair(let invite):
            activePairingInvite = invite
            showPairingSheet = true

        case .composeDraft(let text, let pid, let rid):
            if sessions.pairedRuntimes.isEmpty {
                saveQuickDraft(text)
            } else {
                openQuickCompose(prompt: text, runtimeId: rid, projectId: pid)
            }

        case .openTask(let rid, let pid, let tid, _, _):
            guard sessions.runtime(for: rid) != nil else {
                showBanner("未找到对应的已配对设备", isError: true)
                return
            }
            if sessions.isRevoked(rid) {
                navigationPath.append(AppRoute.deviceRevoked(runtimeId: rid, reason: "电脑已撤销此 iPhone 的访问权限"))
                return
            }
            if !sessions.isOnline(rid) {
                navigationPath.append(AppRoute.deviceOffline(runtimeId: rid))
                return
            }
            // Open directly into TaskChatView — live elicitations automatically engage Composer Morphing!
            let resolvedPid = pid ?? findProjectId(runtimeId: rid, taskId: tid) ?? "__general__"
            let pName = projectName(runtimeId: rid, projectId: resolvedPid)
            navigationPath.append(AppRoute.taskChat(
                key: RuntimeTaskKey(runtimeId: rid, projectId: resolvedPid, taskId: tid),
                projectName: pName,
                isGeneral: resolvedPid == "__general__"
            ))
        }
    }

    private func findProjectId(runtimeId: String, taskId: String) -> String? {
        guard let snap = snapshotsByRuntime[runtimeId] else { return nil }
        for item in snap.inbox.attention + snap.inbox.running where item.task.id == taskId {
            return item.projectId
        }
        for proj in snap.projects where proj.openTasks?.contains(where: { $0.id == taskId }) == true {
            return proj.id
        }
        return nil
    }

    func unlockIfNeeded() async -> Bool {
        let ok = await sessions.authenticateBiometrics(reason: "解锁 Mangosteen")
        if ok { isLocked = false }
        return ok
    }

    func showBanner(_ message: String, isError: Bool) {
        alertBanner = (message, isError)
        Task {
            try? await Task.sleep(for: .seconds(isError ? 3.4 : 2.2))
            if alertBanner?.message == message {
                alertBanner = nil
            }
        }
    }

    // MARK: - Typed Mobile v1 RPC Facade

    private func projectPath(_ projectId: String, _ suffix: String) -> String {
        let encoded = projectId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? projectId
        return "/v1/projects/\(encoded)\(suffix)"
    }

    private func queryValue(_ value: String) -> String {
        value.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? value
    }

    private func runIdempotentWrite<Res: Decodable & Sendable>(
        runtimeId: String,
        projectId: String,
        taskId: String?,
        summary: String,
        method: String = "POST",
        path: String,
        body: Data? = nil
    ) async throws -> Res {
        let tx = try sessions.transport(for: runtimeId)
        let key = "ios-\(UUID().uuidString.lowercased())"
        var op = PendingWriteOperation(
            idempotencyKey: key,
            runtimeId: runtimeId,
            projectId: projectId,
            taskId: taskId,
            summary: summary,
            state: .sending
        )
        recordPendingOp(op)
        do {
            let res: Res = try await tx.request(
                MobileRPCRequest(method: method, path: path, idempotencyKey: key, bodyData: body)
            )
            clearPendingOp(idempotencyKey: key)
            return res
        } catch let err as TransportError {
            switch err {
            case .remoteError:
                clearPendingOp(idempotencyKey: key)
            default:
                op.state = .unknown
                recordPendingOp(op)
            }
            throw err
        } catch {
            op.state = .unknown
            recordPendingOp(op)
            throw error
        }
    }

    func fetchProjectTasks(runtimeId: String, projectId: String, scope: String = "open", query: String = "") async throws -> [MobileTaskSummary] {
        let tx = try sessions.transport(for: runtimeId)
        var path = projectPath(projectId, "/tasks?scope=\(queryValue(scope))")
        if !query.isEmpty { path += "&q=\(queryValue(query))" }
        let res: TaskListResponse = try await tx.request(MobileRPCRequest(method: "GET", path: path))
        return res.items
    }

    func fetchTaskDetail(key: RuntimeTaskKey) async throws -> TaskDetailResponse {
        do {
            let tx = try sessions.transport(for: key.runtimeId)
            let res: TaskDetailResponse = try await tx.request(
                MobileRPCRequest(method: "GET", path: projectPath(key.projectId, "/tasks/\(key.taskId)"))
            )
            taskDetailsByKey[key] = res
            if cacheRecentConversations, let db = localDB {
                try? await db.saveTaskDetail(key: key, response: res)
            }
            return res
        } catch {
            if let cached = taskDetailsByKey[key] { return cached }
            if cacheRecentConversations, let db = localDB, let disk = await db.loadTaskDetail(key: key) {
                taskDetailsByKey[key] = disk
                return disk
            }
            throw error
        }
    }

    func fetchBranches(runtimeId: String, projectId: String) async throws -> ProjectBranchesResponse {
        let tx = try sessions.transport(for: runtimeId)
        return try await tx.request(MobileRPCRequest(method: "GET", path: projectPath(projectId, "/branches")))
    }

    func uploadAttachments(runtimeId: String, files: [(name: String, data: Data)]) async throws -> [AttachmentMeta] {
        let tx = try sessions.transport(for: runtimeId)
        struct UploadItem: Encodable { let name: String; let dataB64: String }
        struct UploadReq: Encodable { let files: [UploadItem] }
        let req = try MobileRPCRequest.json(
            method: "POST",
            path: "/v1/uploads",
            body: UploadReq(files: files.map { UploadItem(name: $0.name, dataB64: $0.data.base64EncodedString()) })
        )
        let res: UploadAttachmentsResponse = try await tx.request(req)
        return res.attachments
    }

    func createTask(
        runtimeId: String,
        projectId: String,
        initialPrompt: String,
        title: String? = nil,
        mode: String = "auto",
        branchMode: String = "spawn",
        branch: String? = nil,
        baseBranch: String? = nil,
        stagedAttachmentIds: [String] = [],
        runnerOverride: ModelTarget? = nil
    ) async throws -> TaskDetail {
        struct Body: Encodable {
            let title: String?
            let initialPrompt: String
            let mode: String
            let branchMode: String
            let branch: String?
            let baseBranch: String?
            let stagedAttachmentIds: [String]?
            let runnerOverride: ModelTarget?
        }
        let bodyData = try JSONEncoder().encode(Body(
            title: title?.isEmpty == false ? title : nil,
            initialPrompt: initialPrompt,
            mode: mode,
            branchMode: branchMode,
            branch: branch?.isEmpty == false ? branch : nil,
            baseBranch: baseBranch?.isEmpty == false ? baseBranch : nil,
            stagedAttachmentIds: stagedAttachmentIds.isEmpty ? nil : stagedAttachmentIds,
            runnerOverride: runnerOverride
        ))
        let res: TaskCreateResponse = try await runIdempotentWrite(
            runtimeId: runtimeId,
            projectId: projectId,
            taskId: nil,
            summary: "创建任务",
            path: projectPath(projectId, "/tasks"),
            body: bodyData
        )
        await refreshSnapshot(runtimeId: runtimeId)
        return res.detail
    }

    func sendTurn(
        key: RuntimeTaskKey,
        text: String,
        mode: String,
        dispatch: String = "send",
        stagedAttachmentIds: [String] = [],
        runnerOverride: ModelTarget? = nil
    ) async throws -> TaskDetail {
        struct Body: Encodable {
            let text: String
            let mode: String
            let dispatch: String
            let stagedAttachmentIds: [String]?
            let runnerOverride: ModelTarget?
        }
        let bodyData = try JSONEncoder().encode(Body(
            text: text,
            mode: mode,
            dispatch: dispatch,
            stagedAttachmentIds: stagedAttachmentIds.isEmpty ? nil : stagedAttachmentIds,
            runnerOverride: runnerOverride
        ))
        let res: TaskDetailOnlyResponse = try await runIdempotentWrite(
            runtimeId: key.runtimeId,
            projectId: key.projectId,
            taskId: key.taskId,
            summary: dispatch == "queue" ? "排队补充消息" : (dispatch == "steer" ? "实时插话引导" : "发送任务指令"),
            path: projectPath(key.projectId, "/tasks/\(key.taskId)/turns"),
            body: bodyData
        )
        taskDetailRevisionByKey[key, default: 0] += 1
        return res.detail
    }

    func stopRun(key: RuntimeTaskKey, runId: String? = nil) async throws {
        let tx = try sessions.transport(for: key.runtimeId)
        struct Body: Encodable { let runId: String? }
        try await tx.requestVoid(try MobileRPCRequest.json(
            method: "POST",
            path: projectPath(key.projectId, "/tasks/\(key.taskId)/stop"),
            body: Body(runId: runId)
        ))
        taskDetailRevisionByKey[key, default: 0] += 1
    }

    func dismissAttention(key: RuntimeTaskKey) async throws {
        let tx = try sessions.transport(for: key.runtimeId)
        try await tx.requestVoid(MobileRPCRequest(
            method: "POST",
            path: projectPath(key.projectId, "/tasks/\(key.taskId)/attention/dismiss"),
            bodyData: Data("{}".utf8)
        ))
        await refreshSnapshot(runtimeId: key.runtimeId)
    }

    func renameTask(key: RuntimeTaskKey, title: String) async throws {
        let tx = try sessions.transport(for: key.runtimeId)
        struct Body: Encodable { let title: String }
        try await tx.requestVoid(try MobileRPCRequest.json(
            method: "PATCH",
            path: projectPath(key.projectId, "/tasks/\(key.taskId)"),
            body: Body(title: title)
        ))
        taskDetailRevisionByKey[key, default: 0] += 1
        await refreshSnapshot(runtimeId: key.runtimeId)
    }

    func editQueuedTurn(key: RuntimeTaskKey, queuedId: String, text: String) async throws {
        let tx = try sessions.transport(for: key.runtimeId)
        struct Body: Encodable { let text: String }
        try await tx.requestVoid(try MobileRPCRequest.json(
            method: "PATCH",
            path: projectPath(key.projectId, "/tasks/\(key.taskId)/queue/\(queuedId)"),
            body: Body(text: text)
        ))
        taskDetailRevisionByKey[key, default: 0] += 1
    }

    func steerQueuedTurn(key: RuntimeTaskKey, queuedId: String) async throws {
        let _: TaskDetailOnlyResponse = try await runIdempotentWrite(
            runtimeId: key.runtimeId,
            projectId: key.projectId,
            taskId: key.taskId,
            summary: "插队执行排队消息",
            path: projectPath(key.projectId, "/tasks/\(key.taskId)/queue/\(queuedId)/steer"),
            body: Data("{}".utf8)
        )
        taskDetailRevisionByKey[key, default: 0] += 1
    }

    func deleteQueuedTurn(key: RuntimeTaskKey, queuedId: String) async throws {
        let tx = try sessions.transport(for: key.runtimeId)
        try await tx.requestVoid(MobileRPCRequest(
            method: "DELETE",
            path: projectPath(key.projectId, "/tasks/\(key.taskId)/queue/\(queuedId)")
        ))
        taskDetailRevisionByKey[key, default: 0] += 1
    }

    func clearQueue(key: RuntimeTaskKey) async throws {
        let tx = try sessions.transport(for: key.runtimeId)
        try await tx.requestVoid(MobileRPCRequest(
            method: "DELETE",
            path: projectPath(key.projectId, "/tasks/\(key.taskId)/queue")
        ))
        taskDetailRevisionByKey[key, default: 0] += 1
    }

    func drainQueue(key: RuntimeTaskKey) async throws {
        let tx = try sessions.transport(for: key.runtimeId)
        try await tx.requestVoid(MobileRPCRequest(
            method: "POST",
            path: projectPath(key.projectId, "/tasks/\(key.taskId)/queue/drain"),
            bodyData: Data("{}".utf8)
        ))
        taskDetailRevisionByKey[key, default: 0] += 1
    }

    func consultOracle(key: RuntimeTaskKey, question: String, target: ModelTarget? = nil) async throws -> TaskDetail {
        struct Body: Encodable { let question: String; let target: ModelTarget? }
        let bodyData = try JSONEncoder().encode(Body(question: question, target: target))
        let res: TaskDetailOnlyResponse = try await runIdempotentWrite(
            runtimeId: key.runtimeId,
            projectId: key.projectId,
            taskId: key.taskId,
            summary: "发起专家会诊",
            path: projectPath(key.projectId, "/tasks/\(key.taskId)/consult"),
            body: bodyData
        )
        taskDetailRevisionByKey[key, default: 0] += 1
        return res.detail
    }

    func fetchElicitationStatus(runtimeId: String, elicitationId: String) async throws -> ElicitationStatusResponse {
        let tx = try sessions.transport(for: runtimeId)
        return try await tx.request(MobileRPCRequest(method: "GET", path: "/v1/elicitations/\(elicitationId)"))
    }

    func resolveElicitation(
        runtimeId: String,
        projectId: String,
        taskId: String,
        runId: String,
        elicitationId: String,
        action: String,
        contentJSONData: Data? = nil
    ) async throws {
        var dict: [String: Any] = ["action": action]
        if let contentJSONData,
           let parsed = try? JSONSerialization.jsonObject(with: contentJSONData) {
            dict["content"] = parsed
        }
        let bodyData = try JSONSerialization.data(withJSONObject: dict)
        struct OkAck: Decodable, Sendable {}
        let _: OkAck = try await runIdempotentWrite(
            runtimeId: runtimeId,
            projectId: projectId,
            taskId: taskId,
            summary: action == "accept" ? "确认任务操作" : "拒绝任务操作",
            path: "/v1/runs/\(runId)/elicitations/\(elicitationId)",
            body: bodyData
        )
        await refreshSnapshot(runtimeId: runtimeId)
        taskDetailRevisionByKey[RuntimeTaskKey(runtimeId: runtimeId, projectId: projectId, taskId: taskId), default: 0] += 1
    }

    func fetchDiff(key: RuntimeTaskKey) async throws -> TaskDiffResponse {
        let tx = try sessions.transport(for: key.runtimeId)
        return try await tx.request(MobileRPCRequest(method: "GET", path: projectPath(key.projectId, "/tasks/\(key.taskId)/diff")))
    }

    func runChecks(key: RuntimeTaskKey, checkIds: [String]? = nil, forceFresh: Bool = true) async throws -> TaskChecksRunResponse {
        struct Body: Encodable { let checkIds: [String]?; let forceFresh: Bool }
        let bodyData = try JSONEncoder().encode(Body(checkIds: checkIds, forceFresh: forceFresh))
        let res: TaskChecksRunResponse = try await runIdempotentWrite(
            runtimeId: key.runtimeId,
            projectId: key.projectId,
            taskId: key.taskId,
            summary: "运行项目检查",
            path: projectPath(key.projectId, "/tasks/\(key.taskId)/checks"),
            body: bodyData
        )
        taskDetailRevisionByKey[key, default: 0] += 1
        return res
    }

    func fetchCheckLog(key: RuntimeTaskKey, resultId: String) async throws -> String {
        let tx = try sessions.transport(for: key.runtimeId)
        let res: CheckLogResponse = try await tx.request(
            MobileRPCRequest(method: "GET", path: projectPath(key.projectId, "/tasks/\(key.taskId)/checks/\(resultId)/log"))
        )
        return res.log
    }

    func updateReviewFinding(key: RuntimeTaskKey, reviewId: String?, findingId: String, disposition: String, reason: String? = nil) async throws -> TaskDetail {
        let tx = try sessions.transport(for: key.runtimeId)
        struct Body: Encodable { let reviewId: String?; let findingId: String; let disposition: String; let reason: String? }
        let res: TaskDetailOnlyResponse = try await tx.request(try MobileRPCRequest.json(
            method: "PATCH",
            path: projectPath(key.projectId, "/tasks/\(key.taskId)/review-findings"),
            body: Body(reviewId: reviewId, findingId: findingId, disposition: disposition, reason: reason)
        ))
        taskDetailRevisionByKey[key, default: 0] += 1
        return res.detail
    }

    func retryReview(key: RuntimeTaskKey) async throws {
        struct RetryRes: Decodable, Sendable { let runId: String? }
        let _: RetryRes = try await runIdempotentWrite(
            runtimeId: key.runtimeId,
            projectId: key.projectId,
            taskId: key.taskId,
            summary: "重试审查或运行",
            path: projectPath(key.projectId, "/tasks/\(key.taskId)/retry"),
            body: Data("{}".utf8)
        )
        taskDetailRevisionByKey[key, default: 0] += 1
    }

    func fetchDeliverySuggest(key: RuntimeTaskKey) async throws -> DeliverySuggestResponse {
        let tx = try sessions.transport(for: key.runtimeId)
        return try await tx.request(MobileRPCRequest(
            method: "POST",
            path: projectPath(key.projectId, "/tasks/\(key.taskId)/deliver/suggest"),
            bodyData: Data("{}".utf8)
        ))
    }

    func fetchOverlaps(runtimeId: String, projectId: String) async throws -> WorktreeOverlapsResponse {
        let tx = try sessions.transport(for: runtimeId)
        return try await tx.request(MobileRPCRequest(method: "GET", path: projectPath(projectId, "/overlaps")))
    }

    func deliverPr(
        key: RuntimeTaskKey,
        commitMessage: String,
        prTitle: String,
        prBody: String,
        baseBranch: String?,
        expectedCodeTreeHash: String?
    ) async throws -> TaskDetail {
        struct Body: Encodable {
            let commitMessage: String
            let prTitle: String
            let prBody: String
            let baseBranch: String?
            let expectedCodeTreeHash: String?
        }
        let bodyData = try JSONEncoder().encode(Body(
            commitMessage: commitMessage,
            prTitle: prTitle,
            prBody: prBody,
            baseBranch: baseBranch,
            expectedCodeTreeHash: expectedCodeTreeHash
        ))
        let res: DeliveryActionResponse = try await runIdempotentWrite(
            runtimeId: key.runtimeId,
            projectId: key.projectId,
            taskId: key.taskId,
            summary: "创建 PR 交付",
            path: projectPath(key.projectId, "/tasks/\(key.taskId)/deliver/pr"),
            body: bodyData
        )
        await refreshSnapshot(runtimeId: key.runtimeId)
        taskDetailRevisionByKey[key, default: 0] += 1
        return res.detail
    }

    func deliverMerge(
        key: RuntimeTaskKey,
        commitMessage: String,
        targetBranch: String?,
        push: Bool,
        expectedCodeTreeHash: String?
    ) async throws -> TaskDetail {
        struct Body: Encodable {
            let commitMessage: String
            let targetBranch: String?
            let push: Bool
            let expectedCodeTreeHash: String?
        }
        let bodyData = try JSONEncoder().encode(Body(
            commitMessage: commitMessage,
            targetBranch: targetBranch,
            push: push,
            expectedCodeTreeHash: expectedCodeTreeHash
        ))
        let res: DeliveryActionResponse = try await runIdempotentWrite(
            runtimeId: key.runtimeId,
            projectId: key.projectId,
            taskId: key.taskId,
            summary: "合入主分支交付",
            path: projectPath(key.projectId, "/tasks/\(key.taskId)/deliver/merge"),
            body: bodyData
        )
        await refreshSnapshot(runtimeId: key.runtimeId)
        taskDetailRevisionByKey[key, default: 0] += 1
        return res.detail
    }

    func deliverCommit(
        key: RuntimeTaskKey,
        commitMessage: String,
        push: Bool,
        releaseLocalWorktree: Bool = false,
        expectedCodeTreeHash: String?
    ) async throws -> TaskDetail {
        struct Body: Encodable {
            let commitMessage: String
            let push: Bool
            let releaseLocalWorktree: Bool
            let expectedCodeTreeHash: String?
        }
        let bodyData = try JSONEncoder().encode(Body(
            commitMessage: commitMessage,
            push: push,
            releaseLocalWorktree: releaseLocalWorktree,
            expectedCodeTreeHash: expectedCodeTreeHash
        ))
        let res: DeliveryActionResponse = try await runIdempotentWrite(
            runtimeId: key.runtimeId,
            projectId: key.projectId,
            taskId: key.taskId,
            summary: "提交代码改动",
            path: projectPath(key.projectId, "/tasks/\(key.taskId)/deliver/commit"),
            body: bodyData
        )
        await refreshSnapshot(runtimeId: key.runtimeId)
        taskDetailRevisionByKey[key, default: 0] += 1
        return res.detail
    }

    func deliverPush(key: RuntimeTaskKey, expectedCommitHash: String? = nil) async throws -> TaskDetail {
        struct Body: Encodable { let expectedCommitHash: String? }
        let bodyData = try JSONEncoder().encode(Body(expectedCommitHash: expectedCommitHash))
        let res: DeliveryActionResponse = try await runIdempotentWrite(
            runtimeId: key.runtimeId,
            projectId: key.projectId,
            taskId: key.taskId,
            summary: "推送至远端仓库",
            path: projectPath(key.projectId, "/tasks/\(key.taskId)/deliver/push"),
            body: bodyData
        )
        await refreshSnapshot(runtimeId: key.runtimeId)
        taskDetailRevisionByKey[key, default: 0] += 1
        return res.detail
    }

    func syncPr(key: RuntimeTaskKey) async throws -> TaskDetail {
        let res: DeliveryActionResponse = try await runIdempotentWrite(
            runtimeId: key.runtimeId,
            projectId: key.projectId,
            taskId: key.taskId,
            summary: "同步 PR 状态",
            path: projectPath(key.projectId, "/tasks/\(key.taskId)/deliver/sync-pr"),
            body: Data("{}".utf8)
        )
        await refreshSnapshot(runtimeId: key.runtimeId)
        taskDetailRevisionByKey[key, default: 0] += 1
        return res.detail
    }

    func closeTask(key: RuntimeTaskKey) async throws {
        let _: TaskDetailOnlyResponse = try await runIdempotentWrite(
            runtimeId: key.runtimeId,
            projectId: key.projectId,
            taskId: key.taskId,
            summary: "结束任务",
            path: projectPath(key.projectId, "/tasks/\(key.taskId)/close"),
            body: Data("{}".utf8)
        )
        await refreshSnapshot(runtimeId: key.runtimeId)
        taskDetailRevisionByKey[key, default: 0] += 1
    }

    func reopenTask(key: RuntimeTaskKey) async throws {
        let _: TaskDetailOnlyResponse = try await runIdempotentWrite(
            runtimeId: key.runtimeId,
            projectId: key.projectId,
            taskId: key.taskId,
            summary: "重新打开任务",
            path: projectPath(key.projectId, "/tasks/\(key.taskId)/reopen"),
            body: Data("{}".utf8)
        )
        await refreshSnapshot(runtimeId: key.runtimeId)
        taskDetailRevisionByKey[key, default: 0] += 1
    }

    func savePlan(key: RuntimeTaskKey, markdown: String) async throws {
        let tx = try sessions.transport(for: key.runtimeId)
        struct Body: Encodable { let markdown: String }
        try await tx.requestVoid(try MobileRPCRequest.json(
            method: "PUT",
            path: projectPath(key.projectId, "/tasks/\(key.taskId)/plan"),
            body: Body(markdown: markdown)
        ))
        taskDetailRevisionByKey[key, default: 0] += 1
    }

    func fetchRunTrace(key: RuntimeTaskKey, runId: String) async throws -> RunTraceResponse {
        let tx = try sessions.transport(for: key.runtimeId)
        return try await tx.request(
            MobileRPCRequest(method: "GET", path: projectPath(key.projectId, "/tasks/\(key.taskId)/runs/\(runId)/trace"))
        )
    }

    func fetchRunLog(key: RuntimeTaskKey, runId: String) async throws -> String {
        let tx = try sessions.transport(for: key.runtimeId)
        let res: RunLogResponse = try await tx.request(
            MobileRPCRequest(method: "GET", path: projectPath(key.projectId, "/tasks/\(key.taskId)/runs/\(runId)/log"))
        )
        return res.log
    }

    func fetchHandoffPreview(key: RuntimeTaskKey) async throws -> TaskHandoffPreview {
        let tx = try sessions.transport(for: key.runtimeId)
        let res: TaskHandoffPreviewResponse = try await tx.request(
            MobileRPCRequest(method: "GET", path: projectPath(key.projectId, "/tasks/\(key.taskId)/handoff/preview"))
        )
        return res.preview
    }

    func createHandoff(
        key: RuntimeTaskKey,
        title: String,
        briefMarkdown: String,
        originMode: String,
        copyPlan: Bool,
        closeSource: Bool,
        initialPrompt: String?
    ) async throws -> TaskDetail {
        struct Body: Encodable {
            let title: String
            let briefMarkdown: String
            let originMode: String
            let copyPlan: Bool
            let closeSource: Bool
            let initialPrompt: String?
        }
        let bodyData = try JSONEncoder().encode(Body(
            title: title,
            briefMarkdown: briefMarkdown,
            originMode: originMode,
            copyPlan: copyPlan,
            closeSource: closeSource,
            initialPrompt: initialPrompt?.isEmpty == false ? initialPrompt : nil
        ))
        let res: TaskHandoffCreateResponse = try await runIdempotentWrite(
            runtimeId: key.runtimeId,
            projectId: key.projectId,
            taskId: key.taskId,
            summary: "交接新任务",
            path: projectPath(key.projectId, "/tasks/\(key.taskId)/handoff"),
            body: bodyData
        )
        await refreshSnapshot(runtimeId: key.runtimeId)
        return res.detail
    }

    func promoteGeneralTask(
        runtimeId: String,
        sourceTaskId: String,
        targetProjectId: String,
        title: String?,
        useWorktree: Bool,
        closeSource: Bool,
        initialPrompt: String?
    ) async throws -> PromoteTaskResponse {
        struct Body: Encodable {
            let targetProjectId: String
            let title: String?
            let useWorktree: Bool
            let closeSource: Bool
            let initialPrompt: String?
        }
        let bodyData = try JSONEncoder().encode(Body(
            targetProjectId: targetProjectId,
            title: title?.isEmpty == false ? title : nil,
            useWorktree: useWorktree,
            closeSource: closeSource,
            initialPrompt: initialPrompt?.isEmpty == false ? initialPrompt : nil
        ))
        let res: PromoteTaskResponse = try await runIdempotentWrite(
            runtimeId: runtimeId,
            projectId: "__general__",
            taskId: sourceTaskId,
            summary: "转入代码项目",
            path: projectPath("__general__", "/tasks/\(sourceTaskId)/promote"),
            body: bodyData
        )
        await refreshSnapshot(runtimeId: runtimeId)
        return res
    }

    func fetchTaskFiles(key: RuntimeTaskKey, query: String = "") async throws -> [String] {
        let tx = try sessions.transport(for: key.runtimeId)
        let res: TaskFilesListResponse = try await tx.request(
            MobileRPCRequest(method: "GET", path: projectPath(key.projectId, "/tasks/\(key.taskId)/files?q=\(queryValue(query))"))
        )
        return res.files
    }

    func fetchRepoFile(key: RuntimeTaskKey, path: String) async throws -> RepoFilePreviewResponse {
        let tx = try sessions.transport(for: key.runtimeId)
        return try await tx.request(
            MobileRPCRequest(method: "GET", path: projectPath(key.projectId, "/tasks/\(key.taskId)/repo-file?path=\(queryValue(path))"))
        )
    }

    func fetchScratchFiles(key: RuntimeTaskKey) async throws -> [ScratchFileEntry] {
        let tx = try sessions.transport(for: key.runtimeId)
        let res: ScratchFilesResponse = try await tx.request(
            MobileRPCRequest(method: "GET", path: projectPath(key.projectId, "/tasks/\(key.taskId)/scratch-files"))
        )
        return res.files
    }

    func fetchScratchFileContent(key: RuntimeTaskKey, path: String) async throws -> ScratchFileContentResponse {
        let tx = try sessions.transport(for: key.runtimeId)
        return try await tx.request(
            MobileRPCRequest(method: "GET", path: projectPath(key.projectId, "/tasks/\(key.taskId)/scratch-files/content?path=\(queryValue(path))"))
        )
    }

    func fetchPreviewStatus(key: RuntimeTaskKey) async throws -> SandboxPreviewInfo {
        let tx = try sessions.transport(for: key.runtimeId)
        let res: SandboxPreviewResponse = try await tx.request(
            MobileRPCRequest(method: "GET", path: projectPath(key.projectId, "/tasks/\(key.taskId)/preview"))
        )
        return res.preview
    }

    func fetchNotificationPrefs(runtimeId: String) async throws -> MobileNotificationPrefsResponse {
        let tx = try sessions.transport(for: runtimeId)
        return try await tx.request(MobileRPCRequest(method: "GET", path: "/v1/notifications/preferences"))
    }

    func updateNotificationPrefs(runtimeId: String, categories: MobileNotificationCategories) async throws -> MobileNotificationPrefsResponse {
        let tx = try sessions.transport(for: runtimeId)
        return try await tx.request(try MobileRPCRequest.json(
            method: "PUT",
            path: "/v1/notifications/preferences",
            body: categories
        ))
    }
}
