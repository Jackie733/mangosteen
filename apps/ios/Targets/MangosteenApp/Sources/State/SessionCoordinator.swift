import Foundation
import LocalAuthentication
import MangosteenCrypto
import MangosteenProtocol
import MangosteenTransport
import Observation

/// Manages Noise_IK / Noise_XX multi-runtime connections, Bonjour LAN discovery,
/// NWPathMonitor auto-reconnection, Keychain paired device persistence, and Face ID auth.
@MainActor
@Observable
final class SessionCoordinator {
    var pairedRuntimes: [PairedRuntimeRecord] = []
    var connectionStates: [String: TransportConnectionState] = [:]
    var networkInterface: NetworkInterfaceSummary = .other
    var discoveredLanByRuntimeId: [String: String] = [:]

    let clientKeys: X25519KeyPair

    @ObservationIgnored private let networkMonitor = NetworkLanMonitor()
    @ObservationIgnored private var monitorTask: Task<Void, Never>?
    @ObservationIgnored private var transports: [String: NoiseWebSocketTransport] = [:]
    @ObservationIgnored private var listenerTasks: [String: Task<Void, Never>] = [:]

    @ObservationIgnored var onConnected: ((String) async -> (instanceNonce: String?, currentSeq: Int?))?
    @ObservationIgnored var onEvent: ((String, TransportIncomingEvent) async -> Void)?
    @ObservationIgnored var onRevoked: ((String, String) -> Void)?

    init() {
        self.clientKeys = (try? KeychainStore.loadOrCreateClientKeyPair()) ?? X25519KeyPair.generate()
        self.pairedRuntimes = Self.loadPairedRuntimes()
        startNetworkMonitor()
    }

    var onlineCount: Int {
        pairedRuntimes.filter { isOnline($0.runtimeId) }.count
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

    func state(for runtimeId: String) -> TransportConnectionState {
        connectionStates[runtimeId] ?? .offline(reason: nil)
    }

    func isOnline(_ runtimeId: String) -> Bool {
        connectionStates[runtimeId]?.isOnline ?? false
    }

    func isRevoked(_ runtimeId: String) -> Bool {
        connectionStates[runtimeId]?.isRevoked ?? false
    }

    func transport(for runtimeId: String) throws -> NoiseWebSocketTransport {
        guard let tx = transports[runtimeId] else { throw TransportError.notConnected }
        return tx
    }

    // MARK: - Connection Lifecycle

    func connectAll() {
        for rt in pairedRuntimes {
            connectRuntime(rt)
        }
    }

    func reconnectOfflineRuntimes() {
        for rt in pairedRuntimes {
            if case .offline = state(for: rt.runtimeId) {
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

        listenerTasks[record.runtimeId] = Task { [weak self] in
            guard let self else { return }
            let stateTask = Task { [weak self] in
                for await state in transport.stateStream {
                    guard let self else { return }
                    self.connectionStates[record.runtimeId] = state
                    if case .revoked(let reason) = state {
                        self.onRevoked?(record.runtimeId, reason)
                    }
                }
            }
            let eventTask = Task { [weak self] in
                for await ev in transport.eventStream {
                    guard let self else { return }
                    await self.onEvent?(record.runtimeId, ev)
                }
            }
            do {
                try await transport.connect()
                let cursor = await self.onConnected?(record.runtimeId)
                try? await transport.resumeEvents(
                    instanceNonce: cursor?.instanceNonce,
                    sinceSeq: cursor?.currentSeq
                )
            } catch {
                // State stream emits offline or revoked state cleanly.
            }
            await stateTask.value
            await eventTask.value
        }
    }

    func pingRuntime(runtimeId: String) async throws -> Int {
        let tx = try transport(for: runtimeId)
        let ms = try await tx.ping()
        if case .online(let route, _) = connectionStates[runtimeId] {
            connectionStates[runtimeId] = .online(route: route, rttMs: ms)
        }
        return ms
    }

    // MARK: - Device Registry Persistence

    func upsertRuntime(_ record: PairedRuntimeRecord, connect: Bool = true) {
        if let idx = pairedRuntimes.firstIndex(where: { $0.runtimeId == record.runtimeId }) {
            pairedRuntimes[idx] = record
        } else {
            pairedRuntimes.append(record)
        }
        persistPairedRuntimes()
        if connect {
            connectRuntime(record)
        }
    }

    func updateSyncedPolicy(runtimeId: String, policy: MobileClientPolicy) {
        guard let idx = pairedRuntimes.firstIndex(where: { $0.runtimeId == runtimeId }) else { return }
        pairedRuntimes[idx].lastSyncedAt = Date()
        pairedRuntimes[idx].policy = policy
        persistPairedRuntimes()
    }

    func removeRuntime(runtimeId: String) {
        listenerTasks[runtimeId]?.cancel()
        listenerTasks.removeValue(forKey: runtimeId)
        let old = transports.removeValue(forKey: runtimeId)
        Task { await old?.disconnect() }
        pairedRuntimes.removeAll { $0.runtimeId == runtimeId }
        connectionStates.removeValue(forKey: runtimeId)
        persistPairedRuntimes()
    }

    // MARK: - Biometric Authentication

    func authenticateBiometrics(reason: String) async -> Bool {
        let context = LAContext()
        var err: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &err) else {
            return true
        }
        do {
            return try await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason)
        } catch {
            return false
        }
    }

    // MARK: - Network & Bonjour Monitoring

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
                    if case .offline = state(for: rt.runtimeId) {
                        connectRuntime(rt)
                    }
                }
            }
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
