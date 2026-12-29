import Foundation
import LocalAuthentication
import MangosteenCrypto
import MangosteenProtocol
import MangosteenTransport
import Observation
import UIKit

@MainActor
@Observable
final class AppModel {
    enum TopTab: Hashable {
        case inbox, projects, devices, settings
    }

    var selectedTab: TopTab = .inbox
    var pairedRuntimes: [PairedRuntimeRecord] = []
    var connectionStates: [String: TransportConnectionState] = [:]
    var snapshotsByRuntime: [String: MobileSnapshotResponse] = [:]
    var localDrafts: [String] = []
    var requireFaceIDOnOpen: Bool {
        didSet { UserDefaults.standard.set(requireFaceIDOnOpen, forKey: "mgs.faceid.open") }
    }
    var isLocked = false
    var activePairingInvite: ParsedPairingURI?
    var pendingDeepLinkBanner: String?
    var toastMessage: String?

    let clientKeys: X25519KeyPair
    private var transports: [String: NoiseWebSocketTransport] = [:]
    private var listenerTasks: [String: Task<Void, Never>] = [:]

    init() {
        self.requireFaceIDOnOpen = UserDefaults.standard.object(forKey: "mgs.faceid.open") as? Bool ?? false
        self.clientKeys = (try? KeychainStore.loadOrCreateClientKeyPair()) ?? X25519KeyPair.generate()
        self.pairedRuntimes = Self.loadPairedRuntimes()
        self.localDrafts = UserDefaults.standard.stringArray(forKey: "mgs.local.drafts") ?? []
        if self.requireFaceIDOnOpen {
            self.isLocked = true
        }
    }

    var unifiedInbox: (attention: [UnifiedInboxEntry], running: [UnifiedInboxEntry], onlineBadgeCount: Int) {
        var entries: [UnifiedInboxEntry] = []
        for rt in pairedRuntimes {
            guard let snap = snapshotsByRuntime[rt.runtimeId] else { continue }
            let isOnline: Bool = {
                if case .online = connectionStates[rt.runtimeId] { return true }
                return false
            }()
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

    func connectAll() {
        for rt in pairedRuntimes {
            connectRuntime(rt)
        }
    }

    func connectRuntime(_ record: PairedRuntimeRecord) {
        listenerTasks[record.runtimeId]?.cancel()
        let transport = NoiseWebSocketTransport(record: record, clientKeys: clientKeys)
        transports[record.runtimeId] = transport

        listenerTasks[record.runtimeId] = Task {
            let stateTask = Task {
                for await state in transport.stateStream {
                    self.connectionStates[record.runtimeId] = state
                    if case .revoked = state {
                        self.handleRevoked(runtimeId: record.runtimeId)
                    }
                }
            }
            let eventTask = Task {
                for await ev in transport.eventStream {
                    switch ev {
                    case .event, .resyncRequired:
                        await self.refreshSnapshot(runtimeId: record.runtimeId)
                    case .authRevoked:
                        self.handleRevoked(runtimeId: record.runtimeId)
                    case .caughtUp:
                        break
                    }
                }
            }
            do {
                try await transport.connect()
                await self.refreshSnapshot(runtimeId: record.runtimeId)
                let snap = self.snapshotsByRuntime[record.runtimeId]
                try? await transport.resumeEvents(instanceNonce: snap?.instanceNonce, sinceSeq: snap?.currentSeq)
            } catch {
                // State stream already reflects offline/revoked status.
            }
            await stateTask.value
            await eventTask.value
        }
    }

    func refreshSnapshot(runtimeId: String) async {
        guard let transport = transports[runtimeId] else { return }
        do {
            let snap: MobileSnapshotResponse = try await transport.request(
                MobileRPCRequest(method: "GET", path: "/v1/snapshot")
            )
            snapshotsByRuntime[runtimeId] = snap
            if let idx = pairedRuntimes.firstIndex(where: { $0.runtimeId == runtimeId }) {
                pairedRuntimes[idx].lastSyncedAt = Date()
                pairedRuntimes[idx].policy = snap.client.policy
                persistPairedRuntimes()
            }
        } catch {
            // Keep cached snapshot intact when transient refresh fails.
        }
    }

    func addPairedRuntime(_ record: PairedRuntimeRecord) {
        if let idx = pairedRuntimes.firstIndex(where: { $0.runtimeId == record.runtimeId }) {
            pairedRuntimes[idx] = record
        } else {
            pairedRuntimes.append(record)
        }
        persistPairedRuntimes()
        connectRuntime(record)
        showToast("已配对 \(record.displayName)")
    }

    func removePairedRuntime(runtimeId: String) {
        listenerTasks[runtimeId]?.cancel()
        listenerTasks.removeValue(forKey: runtimeId)
        let oldTransport = transports.removeValue(forKey: runtimeId)
        Task { await oldTransport?.disconnect() }
        pairedRuntimes.removeAll { $0.runtimeId == runtimeId }
        snapshotsByRuntime.removeValue(forKey: runtimeId)
        connectionStates.removeValue(forKey: runtimeId)
        persistPairedRuntimes()
    }

    func clearCachePreservingDrafts() {
        snapshotsByRuntime.removeAll()
        showToast("已清除本地缓存（草稿与配对设备已保留）")
    }

    func saveLocalDraft(_ text: String) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        localDrafts.insert(trimmed, at: 0)
        UserDefaults.standard.set(localDrafts, forKey: "mgs.local.drafts")
        showToast("已存入本机待确认草稿")
    }

    func handleIncomingURL(_ url: URL) {
        guard let deepLink = MobileDeepLink.parse(url) else { return }
        switch deepLink {
        case .pair(let invite):
            selectedTab = .devices
            activePairingInvite = invite
        case .openTask(let rid, _, let tid, _, _):
            selectedTab = .inbox
            pendingDeepLinkBanner = "正在核验设备 \(rid.prefix(8)) 任务 \(tid) 的实时状态…"
            Task {
                await refreshSnapshot(runtimeId: rid)
                pendingDeepLinkBanner = nil
            }
        case .composeDraft(let text, _, _):
            saveLocalDraft(text)
            selectedTab = .inbox
        }
    }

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

    private func handleRevoked(runtimeId: String) {
        snapshotsByRuntime.removeValue(forKey: runtimeId)
        showToast("电脑已撤销此 iPhone 的访问权限，已停止同步")
    }

    func showToast(_ message: String) {
        toastMessage = message
        Task {
            try? await Task.sleep(for: .seconds(2.5))
            if toastMessage == message { toastMessage = nil }
        }
    }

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
