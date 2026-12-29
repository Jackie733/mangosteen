import Foundation
import LocalAuthentication
import MangosteenCrypto
import MangosteenProtocol
import MangosteenStore
import MangosteenTransport
import Observation
import SwiftUI
import UIKit

public struct LiveTraceEntry: Identifiable, Sendable, Equatable {
    public let id: String
    public let toolName: String
    public let summary: String
    public let isError: Bool
    public let at: Double
}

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

public enum AppRoute: Hashable {
    case projectTasks(runtimeId: String, projectId: String, projectName: String, isGeneral: Bool)
    case taskChat(key: RuntimeTaskKey, projectName: String, isGeneral: Bool)
    case approval(runtimeId: String, item: PendingElicitationItem)
    case questionForm(runtimeId: String, item: PendingElicitationItem)
    case staleInteraction(runtimeId: String, projectId: String?, taskId: String, resolved: RecentlyResolvedElicitation?, message: String)
    case deviceDetail(runtimeId: String)
    case deviceOffline(runtimeId: String)
    case deviceRevoked(runtimeId: String, reason: String)
    case notificationsSettings
    case privacySettings
    case terminalBoundary
}

@MainActor
@Observable
final class AppModel {
    enum TopTab: Hashable {
        case inbox, projects, devices, settings
    }

    var selectedTab: TopTab = .inbox
    var inboxPath = NavigationPath()
    var projectsPath = NavigationPath()
    var devicesPath = NavigationPath()
    var settingsPath = NavigationPath()

    var pairedRuntimes: [PairedRuntimeRecord] = []
    var connectionStates: [String: TransportConnectionState] = [:]
    var snapshotsByRuntime: [String: MobileSnapshotResponse] = [:]
    var taskDetailsByKey: [RuntimeTaskKey: TaskDetailResponse] = [:]
    var taskDetailRevisionByKey: [RuntimeTaskKey: Int] = [:]
    var localDrafts: [LocalDraftRecord] = []
    var pendingOps: [PendingWriteOperation] = []

    // Live streaming state updated directly from Noise WebSocket event stream
    var liveTextByRun: [String: String] = [:]
    var liveThinkingByRun: [String: String] = [:]
    var liveTracesByRun: [String: [LiveTraceEntry]] = [:]
    var livePipelineByKey: [RuntimeTaskKey: PipelinePhaseInfo] = [:]

    // Network & Bonjour status
    var networkInterface: NetworkInterfaceSummary = .other
    var discoveredLanByRuntimeId: [String: String] = [:]

    // Privacy & security preferences (Screen #22)
    var requireFaceIDOnOpen: Bool {
        didSet { UserDefaults.standard.set(requireFaceIDOnOpen, forKey: "mgs.faceid.open") }
    }
    var requireFaceIDForSensitiveActions: Bool {
        didSet { UserDefaults.standard.set(requireFaceIDForSensitiveActions, forKey: "mgs.faceid.sensitive") }
    }
    var cacheRecentConversations: Bool {
        didSet { UserDefaults.standard.set(cacheRecentConversations, forKey: "mgs.cache.conversations") }
    }
    var hasSeenWelcome: Bool {
        didSet { UserDefaults.standard.set(hasSeenWelcome, forKey: "mgs.welcome.seen") }
    }
    var isLocked = false

    // Presentation triggers
    var activePairingInvite: ParsedPairingURI?
    var showPairingSheet = false
    var showCreateTaskSheet = false
    var createTaskPrefillPrompt: String = ""
    var createTaskPrefillRuntimeId: String?
    var createTaskPrefillProjectId: String?
    var showWelcomeSheet = false
    var pendingDeepLinkBanner: String?
    var toastMessage: String?

    let clientKeys: X25519KeyPair
    private var localDB: LocalDatabase?
    private let networkMonitor = NetworkLanMonitor()
    private var monitorTask: Task<Void, Never>?
    private var transports: [String: NoiseWebSocketTransport] = [:]
    private var listenerTasks: [String: Task<Void, Never>] = [:]

    init() {
        self.requireFaceIDOnOpen = UserDefaults.standard.object(forKey: "mgs.faceid.open") as? Bool ?? false
        self.requireFaceIDForSensitiveActions = UserDefaults.standard.object(forKey: "mgs.faceid.sensitive") as? Bool ?? true
        self.cacheRecentConversations = UserDefaults.standard.object(forKey: "mgs.cache.conversations") as? Bool ?? false
        self.hasSeenWelcome = UserDefaults.standard.object(forKey: "mgs.welcome.seen") as? Bool ?? false
        self.clientKeys = (try? KeychainStore.loadOrCreateClientKeyPair()) ?? X25519KeyPair.generate()
        self.pairedRuntimes = Self.loadPairedRuntimes()
        if self.requireFaceIDOnOpen {
            self.isLocked = true
        }
        setupLocalDatabase()
        startNetworkMonitor()
    }

    private func setupLocalDatabase() {
        let baseDir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        let dbUrl = baseDir.appendingPathComponent("Mangosteen/local.sqlite")
        if let db = try? LocalDatabase(fileURL: dbUrl) {
            self.localDB = db
            Task {
                await loadInitialLocalState(db: db)
            }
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

    private func startNetworkMonitor() {
        networkMonitor.start()
        monitorTask = Task { [weak self] in
            guard let self else { return }
            async let p: Void = self.consumePathUpdates()
            async let b: Void = self.consumeBonjourUpdates()
            _ = await (p, b)
        }
    }

    private func consumePathUpdates() async {
        var previous: NetworkInterfaceSummary?
        for await iface in networkMonitor.pathStream {
            networkInterface = iface
            if let prev = previous, prev != iface, iface != .unavailable {
                reconnectOfflineRuntimes()
            }
            previous = iface
        }
    }

    private func consumeBonjourUpdates() async {
        for await discovered in networkMonitor.bonjourStream {
            var map: [String: String] = [:]
            for item in discovered {
                if let rid = item.runtimeId {
                    map[rid] = item.lanAddress
                }
            }
            discoveredLanByRuntimeId = map
            for rt in pairedRuntimes {
                if let lan = map[rt.runtimeId], let tx = transports[rt.runtimeId] {
                    await tx.updateRecord(rt, discoveredLanAddress: lan)
                    if case .offline = connectionStates[rt.runtimeId] {
                        connectRuntime(rt)
                    }
                }
            }
        }
    }

    // MARK: - Derived Cross-Device Views

    var unifiedInbox: (attention: [UnifiedInboxEntry], running: [UnifiedInboxEntry], onlineBadgeCount: Int) {
        var entries: [UnifiedInboxEntry] = []
        for rt in pairedRuntimes {
            guard let snap = snapshotsByRuntime[rt.runtimeId] else { continue }
            let isOnline = connectionStates[rt.runtimeId]?.isOnline ?? false
            for item in snap.inbox.attention + snap.inbox.running {
                entries.append(UnifiedInboxEntry(
                    key: RuntimeTaskKey(runtimeId: rt.runtimeId, projectId: item.projectId, taskId: item.task.id),
                    runtimeName: rt.displayName,
                    projectName: item.projectName,
                    task: item.task,
                    derivedStatus: item.derivedStatus,
                    isRunning: item.isRunning,
                    isRuntimeOnline: isOnline
                ))
            }
        }
        return mergeCrossDeviceInbox(entries: entries)
    }

    var allPendingElicitations: [(runtime: PairedRuntimeRecord, item: PendingElicitationItem)] {
        var out: [(PairedRuntimeRecord, PendingElicitationItem)] = []
        for rt in pairedRuntimes {
            guard connectionStates[rt.runtimeId]?.isOnline == true,
                  let list = snapshotsByRuntime[rt.runtimeId]?.pendingElicitations else { continue }
            for item in list {
                out.append((rt, item))
            }
        }
        return out.sorted { $0.1.requestedAt > $1.1.requestedAt }
    }

    var offlineRuntimes: [PairedRuntimeRecord] {
        pairedRuntimes.filter { rt in
            if case .offline = connectionStates[rt.runtimeId] ?? .offline(reason: nil) { return true }
            return false
        }
    }

    func runtime(for id: String) -> PairedRuntimeRecord? {
        pairedRuntimes.first { $0.runtimeId == id }
    }

    func isRuntimeOnline(_ runtimeId: String) -> Bool {
        connectionStates[runtimeId]?.isOnline ?? false
    }

    func isRuntimeRevoked(_ runtimeId: String) -> Bool {
        connectionStates[runtimeId]?.isRevoked ?? false
    }

    func pendingElicitation(for key: RuntimeTaskKey) -> PendingElicitationItem? {
        snapshotsByRuntime[key.runtimeId]?.pendingElicitations?.first { $0.taskId == key.taskId }
    }

    func projectName(runtimeId: String, projectId: String) -> String {
        if projectId == "__general__" { return "通用对话" }
        return snapshotsByRuntime[runtimeId]?.projects.first(where: { $0.id == projectId })?.name ?? projectId
    }

    // MARK: - Connection Lifecycle

    func connectAll() {
        for rt in pairedRuntimes {
            connectRuntime(rt)
        }
    }

    func reconnectOfflineRuntimes() {
        for rt in pairedRuntimes {
            let st = connectionStates[rt.runtimeId] ?? .offline(reason: nil)
            if case .offline = st {
                connectRuntime(rt)
            }
        }
    }

    func connectRuntime(_ record: PairedRuntimeRecord) {
        listenerTasks[record.runtimeId]?.cancel()
        let discoveredLan = discoveredLanByRuntimeId[record.runtimeId]
        let transport = NoiseWebSocketTransport(
            record: record,
            clientKeys: clientKeys,
            discoveredLanAddress: discoveredLan
        )
        transports[record.runtimeId] = transport

        listenerTasks[record.runtimeId] = Task {
            let stateTask = Task {
                for await state in transport.stateStream {
                    self.connectionStates[record.runtimeId] = state
                    if case .revoked(let reason) = state {
                        self.handleRevoked(runtimeId: record.runtimeId, reason: reason)
                    }
                }
            }
            let eventTask = Task {
                for await ev in transport.eventStream {
                    await self.handleIncomingEvent(runtimeId: record.runtimeId, event: ev)
                }
            }
            do {
                try await transport.connect()
                await self.refreshSnapshot(runtimeId: record.runtimeId)
                await self.reconcilePendingOps(runtimeId: record.runtimeId)
                let snap = self.snapshotsByRuntime[record.runtimeId]
                try? await transport.resumeEvents(instanceNonce: snap?.instanceNonce, sinceSeq: snap?.currentSeq)
            } catch {
                // State stream already emits offline or revoked state.
            }
            await stateTask.value
            await eventTask.value
        }
    }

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
                guard let runId = obj["runId"] as? String, let text = obj["text"] as? String else { return }
                let kind = (obj["kind"] as? String) ?? "text"
                if kind == "thinking" || kind == "reasoning" {
                    liveThinkingByRun[runId, default: ""] += text
                } else {
                    liveTextByRun[runId, default: ""] += text
                }
            case "run.trace":
                guard let runId = obj["runId"] as? String else { return }
                let traceObj = (obj["event"] as? [String: Any]) ?? obj
                let toolName = (traceObj["toolName"] as? String) ?? (traceObj["type"] as? String) ?? "step"
                let summary = (traceObj["summary"] as? String) ?? (traceObj["text"] as? String) ?? toolName
                let isErr = (traceObj["isError"] as? Bool) ?? false
                let entryId = "\(runId)-\(traceObj["seq"] ?? UUID().uuidString)"
                var list = liveTracesByRun[runId] ?? []
                if !list.contains(where: { $0.id == entryId }) {
                    list.append(LiveTraceEntry(
                        id: entryId,
                        toolName: toolName,
                        summary: summary,
                        isError: isErr,
                        at: Date().timeIntervalSince1970 * 1000
                    ))
                    if list.count > 60 { list.removeFirst(list.count - 60) }
                    liveTracesByRun[runId] = list
                }
            case "pipeline.phase":
                if let pid = obj["projectId"] as? String, let tid = obj["taskId"] as? String {
                    let key = RuntimeTaskKey(runtimeId: runtimeId, projectId: pid, taskId: tid)
                    let phase = obj["phase"] as? String
                    if let phase, !phase.isEmpty {
                        livePipelineByKey[key] = PipelinePhaseInfo(
                            phase: phase,
                            checkName: obj["checkName"] as? String,
                            startedAt: obj["startedAt"] as? Double
                        )
                    } else {
                        livePipelineByKey.removeValue(forKey: key)
                    }
                }
            case "run.ended":
                if let runId = obj["runId"] as? String {
                    liveTextByRun.removeValue(forKey: runId)
                    liveThinkingByRun.removeValue(forKey: runId)
                    liveTracesByRun.removeValue(forKey: runId)
                }
                if let pid = obj["projectId"] as? String, let tid = obj["taskId"] as? String {
                    let key = RuntimeTaskKey(runtimeId: runtimeId, projectId: pid, taskId: tid)
                    livePipelineByKey.removeValue(forKey: key)
                    taskDetailRevisionByKey[key, default: 0] += 1
                }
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
        guard let transport = transports[runtimeId] else { return }
        do {
            let snap: MobileSnapshotResponse = try await transport.request(
                MobileRPCRequest(method: "GET", path: "/v1/snapshot")
            )
            snapshotsByRuntime[runtimeId] = snap
            if let db = localDB {
                try? await db.saveSnapshot(snap)
            }
            if let idx = pairedRuntimes.firstIndex(where: { $0.runtimeId == runtimeId }) {
                pairedRuntimes[idx].lastSyncedAt = Date()
                pairedRuntimes[idx].policy = snap.client.policy
                persistPairedRuntimes()
            }
        } catch {
            // Preserve last known cached snapshot cleanly on transient failure.
        }
    }

    func refreshAllOnlineSnapshots() async {
        for rt in pairedRuntimes where isRuntimeOnline(rt.runtimeId) {
            await refreshSnapshot(runtimeId: rt.runtimeId)
        }
    }

    func pingRuntime(runtimeId: String) async throws -> Int {
        guard let tx = transports[runtimeId] else { throw TransportError.notConnected }
        let ms = try await tx.ping()
        if case .online(let route, _) = connectionStates[runtimeId] {
            connectionStates[runtimeId] = .online(route: route, rttMs: ms)
        }
        return ms
    }

    // MARK: - Device & Cache Management

    func addPairedRuntime(_ record: PairedRuntimeRecord) {
        if let idx = pairedRuntimes.firstIndex(where: { $0.runtimeId == record.runtimeId }) {
            pairedRuntimes[idx] = record
        } else {
            pairedRuntimes.append(record)
        }
        hasSeenWelcome = true
        persistPairedRuntimes()
        connectRuntime(record)
        showToast("已配对 \(record.displayName)")
    }

    func updateRuntimeRecord(_ updated: PairedRuntimeRecord, reconnect: Bool = true) {
        guard let idx = pairedRuntimes.firstIndex(where: { $0.runtimeId == updated.runtimeId }) else { return }
        pairedRuntimes[idx] = updated
        persistPairedRuntimes()
        if reconnect {
            connectRuntime(updated)
        }
    }

    func removePairedRuntime(runtimeId: String) {
        listenerTasks[runtimeId]?.cancel()
        listenerTasks.removeValue(forKey: runtimeId)
        let oldTransport = transports.removeValue(forKey: runtimeId)
        Task { await oldTransport?.disconnect() }
        pairedRuntimes.removeAll { $0.runtimeId == runtimeId }
        snapshotsByRuntime.removeValue(forKey: runtimeId)
        connectionStates.removeValue(forKey: runtimeId)
        taskDetailsByKey = taskDetailsByKey.filter { $0.key.runtimeId != runtimeId }
        localDrafts.removeAll { $0.runtimeId == runtimeId }
        pendingOps.removeAll { $0.runtimeId == runtimeId }
        persistPairedRuntimes()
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
        showToast("已清除本地缓存（草稿与配对设备已保留）")
    }

    private func handleRevoked(runtimeId: String, reason: String) {
        snapshotsByRuntime.removeValue(forKey: runtimeId)
        taskDetailsByKey = taskDetailsByKey.filter { $0.key.runtimeId != runtimeId }
        if let db = localDB {
            Task { try? await db.wipeRuntime(runtimeId) }
        }
        showToast("电脑已撤销此 iPhone 的访问权限，已停止同步")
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
        showToast("已存入本机待确认草稿")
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

    /// Reconciles `.unknown` write receipts on reconnect via `GET /v1/idempotency/:key` (never blindly resends).
    func reconcilePendingOps(runtimeId: String) async {
        guard let tx = transports[runtimeId] else { return }
        let targets = pendingOps.filter { $0.runtimeId == runtimeId && $0.state != .confirmed }
        for op in targets {
            do {
                let res: IdempotencyLookupResponse = try await tx.request(
                    MobileRPCRequest(method: "GET", path: "/v1/idempotency/\(op.idempotencyKey)")
                )
                if res.found && res.state == "completed" {
                    clearPendingOp(idempotencyKey: op.idempotencyKey)
                    showToast("已核实：\(op.summary) 已在电脑端生效")
                }
            } catch {
                // Keep op in unknown state until user manually dismisses or retries.
            }
        }
    }

    // MARK: - Deep Link Routing

    func handleIncomingURL(_ url: URL) {
        guard let deepLink = MobileDeepLink.parse(url) else { return }
        switch deepLink {
        case .pair(let invite):
            selectedTab = .devices
            activePairingInvite = invite
            showPairingSheet = true
        case .composeDraft(let text, let pid, let rid):
            if pairedRuntimes.isEmpty {
                saveQuickDraft(text)
                selectedTab = .inbox
            } else {
                createTaskPrefillPrompt = text
                createTaskPrefillProjectId = pid
                createTaskPrefillRuntimeId = rid
                showCreateTaskSheet = true
            }
        case .openTask(let rid, let pid, let tid, let eid, _):
            selectedTab = .inbox
            guard runtime(for: rid) != nil else {
                showToast("未找到对应的已配对设备")
                return
            }
            if isRuntimeRevoked(rid) {
                inboxPath.append(AppRoute.deviceRevoked(runtimeId: rid, reason: "电脑已撤销此 iPhone 的访问权限"))
                return
            }
            if !isRuntimeOnline(rid) {
                inboxPath.append(AppRoute.deviceOffline(runtimeId: rid))
                return
            }
            pendingDeepLinkBanner = "正在核验实时状态…"
            Task {
                defer { pendingDeepLinkBanner = nil }
                if let eid, !eid.isEmpty {
                    do {
                        let status = try await fetchElicitationStatus(runtimeId: rid, elicitationId: eid)
                        if status.status == "pending", let item = status.item {
                            if ElicitationHelper.classifyRisk(item) == .highRisk {
                                inboxPath.append(AppRoute.approval(runtimeId: rid, item: item))
                            } else {
                                inboxPath.append(AppRoute.questionForm(runtimeId: rid, item: item))
                            }
                            return
                        }
                        inboxPath.append(AppRoute.staleInteraction(
                            runtimeId: rid,
                            projectId: status.projectId ?? pid,
                            taskId: tid,
                            resolved: status.resolved,
                            message: status.resolved?.message ?? "该交互请求已被处理或已失效"
                        ))
                        return
                    } catch {
                        // Fall back to opening the task conversation.
                    }
                }
                let resolvedPid = pid ?? findProjectId(runtimeId: rid, taskId: tid) ?? "__general__"
                let pName = projectName(runtimeId: rid, projectId: resolvedPid)
                inboxPath.append(AppRoute.taskChat(
                    key: RuntimeTaskKey(runtimeId: rid, projectId: resolvedPid, taskId: tid),
                    projectName: pName,
                    isGeneral: resolvedPid == "__general__"
                ))
            }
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

    // MARK: - Biometrics

    func authenticateBiometrics(reason: String) async -> Bool {
        let context = LAContext()
        var err: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &err) else {
            isLocked = false
            return true
        }
        do {
            let ok = try await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason)
            if ok { isLocked = false }
            return ok
        } catch {
            return false
        }
    }

    func showToast(_ message: String) {
        toastMessage = message
        Task {
            try? await Task.sleep(for: .seconds(2.6))
            if toastMessage == message { toastMessage = nil }
        }
    }

    // MARK: - Typed Mobile v1 RPC Facade

    private func transport(for runtimeId: String) throws -> NoiseWebSocketTransport {
        guard let tx = transports[runtimeId] else { throw TransportError.notConnected }
        return tx
    }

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
        let tx = try transport(for: runtimeId)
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
                // Explicit server rejection (4xx/5xx): request definitely did not complete as unknown.
                clearPendingOp(idempotencyKey: key)
            default:
                // Network dropped before response arrived: keep as `.unknown` for reconnect lookup!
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
        let tx = try transport(for: runtimeId)
        var path = projectPath(projectId, "/tasks?scope=\(queryValue(scope))")
        if !query.isEmpty { path += "&q=\(queryValue(query))" }
        let res: TaskListResponse = try await tx.request(MobileRPCRequest(method: "GET", path: path))
        return res.items
    }

    func fetchTaskDetail(key: RuntimeTaskKey) async throws -> TaskDetailResponse {
        do {
            let tx = try transport(for: key.runtimeId)
            let res: TaskDetailResponse = try await tx.request(
                MobileRPCRequest(method: "GET", path: projectPath(key.projectId, "/tasks/\(key.taskId)"))
            )
            taskDetailsByKey[key] = res
            if cacheRecentConversations, let db = localDB {
                try? await db.saveTaskDetail(key: key, response: res)
            }
            return res
        } catch {
            if let cached = taskDetailsByKey[key] {
                return cached
            }
            if cacheRecentConversations, let db = localDB, let disk = await db.loadTaskDetail(key: key) {
                taskDetailsByKey[key] = disk
                return disk
            }
            throw error
        }
    }

    func fetchBranches(runtimeId: String, projectId: String) async throws -> ProjectBranchesResponse {
        let tx = try transport(for: runtimeId)
        return try await tx.request(MobileRPCRequest(method: "GET", path: projectPath(projectId, "/branches")))
    }

    func uploadAttachments(runtimeId: String, files: [(name: String, data: Data)]) async throws -> [AttachmentMeta] {
        let tx = try transport(for: runtimeId)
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
            summary: dispatch == "queue" ? "排队补充消息" : (dispatch == "steer" ? "插队引导任务" : "发送任务指令"),
            path: projectPath(key.projectId, "/tasks/\(key.taskId)/turns"),
            body: bodyData
        )
        taskDetailRevisionByKey[key, default: 0] += 1
        return res.detail
    }

    func stopRun(key: RuntimeTaskKey, runId: String? = nil) async throws {
        let tx = try transport(for: key.runtimeId)
        struct Body: Encodable { let runId: String? }
        try await tx.requestVoid(try MobileRPCRequest.json(
            method: "POST",
            path: projectPath(key.projectId, "/tasks/\(key.taskId)/stop"),
            body: Body(runId: runId)
        ))
        taskDetailRevisionByKey[key, default: 0] += 1
    }

    func editQueuedTurn(key: RuntimeTaskKey, queuedId: String, text: String) async throws {
        let tx = try transport(for: key.runtimeId)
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
        let tx = try transport(for: key.runtimeId)
        try await tx.requestVoid(MobileRPCRequest(
            method: "DELETE",
            path: projectPath(key.projectId, "/tasks/\(key.taskId)/queue/\(queuedId)")
        ))
        taskDetailRevisionByKey[key, default: 0] += 1
    }

    func clearQueue(key: RuntimeTaskKey) async throws {
        let tx = try transport(for: key.runtimeId)
        try await tx.requestVoid(MobileRPCRequest(
            method: "DELETE",
            path: projectPath(key.projectId, "/tasks/\(key.taskId)/queue")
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
        let tx = try transport(for: runtimeId)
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
        let tx = try transport(for: key.runtimeId)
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
        let tx = try transport(for: key.runtimeId)
        let res: CheckLogResponse = try await tx.request(
            MobileRPCRequest(method: "GET", path: projectPath(key.projectId, "/tasks/\(key.taskId)/checks/\(resultId)/log"))
        )
        return res.log
    }

    func updateReviewFinding(key: RuntimeTaskKey, reviewId: String?, findingId: String, disposition: String, reason: String? = nil) async throws -> TaskDetail {
        let tx = try transport(for: key.runtimeId)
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
        let tx = try transport(for: key.runtimeId)
        return try await tx.request(MobileRPCRequest(
            method: "POST",
            path: projectPath(key.projectId, "/tasks/\(key.taskId)/deliver/suggest"),
            bodyData: Data("{}".utf8)
        ))
    }

    func fetchOverlaps(runtimeId: String, projectId: String) async throws -> WorktreeOverlapsResponse {
        let tx = try transport(for: runtimeId)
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
        let res: TaskDetailOnlyResponse = try await runIdempotentWrite(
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
        let res: TaskDetailOnlyResponse = try await runIdempotentWrite(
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
        let tx = try transport(for: key.runtimeId)
        struct Body: Encodable { let markdown: String }
        try await tx.requestVoid(try MobileRPCRequest.json(
            method: "PUT",
            path: projectPath(key.projectId, "/tasks/\(key.taskId)/plan"),
            body: Body(markdown: markdown)
        ))
        taskDetailRevisionByKey[key, default: 0] += 1
    }

    func fetchRunTrace(key: RuntimeTaskKey, runId: String) async throws -> RunTraceResponse {
        let tx = try transport(for: key.runtimeId)
        return try await tx.request(
            MobileRPCRequest(method: "GET", path: projectPath(key.projectId, "/tasks/\(key.taskId)/runs/\(runId)/trace"))
        )
    }

    func fetchRunLog(key: RuntimeTaskKey, runId: String) async throws -> String {
        let tx = try transport(for: key.runtimeId)
        let res: RunLogResponse = try await tx.request(
            MobileRPCRequest(method: "GET", path: projectPath(key.projectId, "/tasks/\(key.taskId)/runs/\(runId)/log"))
        )
        return res.log
    }

    func fetchHandoffPreview(key: RuntimeTaskKey) async throws -> TaskHandoffPreview {
        let tx = try transport(for: key.runtimeId)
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
        let tx = try transport(for: key.runtimeId)
        let res: TaskFilesListResponse = try await tx.request(
            MobileRPCRequest(method: "GET", path: projectPath(key.projectId, "/tasks/\(key.taskId)/files?q=\(queryValue(query))"))
        )
        return res.files
    }

    func fetchRepoFile(key: RuntimeTaskKey, path: String) async throws -> RepoFilePreviewResponse {
        let tx = try transport(for: key.runtimeId)
        return try await tx.request(
            MobileRPCRequest(method: "GET", path: projectPath(key.projectId, "/tasks/\(key.taskId)/repo-file?path=\(queryValue(path))"))
        )
    }

    func fetchScratchFiles(key: RuntimeTaskKey) async throws -> [ScratchFileEntry] {
        let tx = try transport(for: key.runtimeId)
        let res: ScratchFilesResponse = try await tx.request(
            MobileRPCRequest(method: "GET", path: projectPath(key.projectId, "/tasks/\(key.taskId)/scratch-files"))
        )
        return res.files
    }

    func fetchScratchFileContent(key: RuntimeTaskKey, path: String) async throws -> ScratchFileContentResponse {
        let tx = try transport(for: key.runtimeId)
        return try await tx.request(
            MobileRPCRequest(method: "GET", path: projectPath(key.projectId, "/tasks/\(key.taskId)/scratch-files/content?path=\(queryValue(path))"))
        )
    }

    func fetchPreviewStatus(key: RuntimeTaskKey) async throws -> SandboxPreviewInfo {
        let tx = try transport(for: key.runtimeId)
        let res: SandboxPreviewResponse = try await tx.request(
            MobileRPCRequest(method: "GET", path: projectPath(key.projectId, "/tasks/\(key.taskId)/preview"))
        )
        return res.preview
    }

    func fetchNotificationPrefs(runtimeId: String) async throws -> MobileNotificationPrefsResponse {
        let tx = try transport(for: runtimeId)
        return try await tx.request(MobileRPCRequest(method: "GET", path: "/v1/notifications/preferences"))
    }

    func updateNotificationPrefs(runtimeId: String, categories: MobileNotificationCategories) async throws -> MobileNotificationPrefsResponse {
        let tx = try transport(for: runtimeId)
        return try await tx.request(try MobileRPCRequest.json(
            method: "PUT",
            path: "/v1/notifications/preferences",
            body: categories
        ))
    }

    // MARK: - Keychain Persistence

    private func persistPairedRuntimes() {
        if let data = try? JSONEncoder().encode(pairedRuntimes) {
            try? KeychainStore.save(data, account: "paired.runtimes.v1")
        }
    }

    private static func loadPairedRuntimes() -> [PairedRuntimeRecord] {
        guard let data = KeychainStore.load(account: "paired.runtimes.v1"),
              let list = try? JSONDecoder().decode([PairedRuntimeRecord].self, from: data) else {
            return []
        }
        return list
    }
}
