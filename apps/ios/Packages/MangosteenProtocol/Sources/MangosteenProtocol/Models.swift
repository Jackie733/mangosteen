import Foundation
import MangosteenCrypto

/// 1-byte outer wire frame discriminators matching `src/server/mobile/mobile_channel.ts`.
public enum MobileWireTag: UInt8, Sendable {
    case pairHandshake = 0x10
    case sessionHandshake = 0x11
    case transport = 0x20
    case controlError = 0x7F
}

/// Canonical three-part isolation key `(runtimeId, projectId, taskId)`.
/// Guarantees identical repo/task IDs on Ubuntu and WSL never collide in caches or navigation.
public struct RuntimeTaskKey: Hashable, Codable, Sendable {
    public let runtimeId: String
    public let projectId: String
    public let taskId: String

    public init(runtimeId: String, projectId: String, taskId: String) {
        self.runtimeId = runtimeId
        self.projectId = projectId
        self.taskId = taskId
    }
}

public enum MobileProjectScope: String, Codable, Sendable {
    case all
    case allowlist
}

public struct MobileClientPolicy: Codable, Sendable, Equatable {
    public let projectScope: MobileProjectScope
    public let allowedProjectIds: [String]
    public let canChat: Bool
    public let canElicit: Bool
    public let canDeliver: Bool
    public let canTerminal: Bool

    public init(
        projectScope: MobileProjectScope = .all,
        allowedProjectIds: [String] = [],
        canChat: Bool = true,
        canElicit: Bool = true,
        canDeliver: Bool = false,
        canTerminal: Bool = false
    ) {
        self.projectScope = projectScope
        self.allowedProjectIds = allowedProjectIds
        self.canChat = canChat
        self.canElicit = canElicit
        self.canDeliver = canDeliver
        self.canTerminal = false
    }
}

public enum RoutePreference: String, Codable, Sendable {
    case automatic
    case lanOnly
}

public struct PairedRuntimeRecord: Codable, Sendable, Identifiable, Equatable {
    public var id: String { runtimeId }
    public let runtimeId: String
    public let clientId: String
    public var displayName: String
    public let runtimePublicKeyB64: String
    public let fingerprint: String
    public var lanAddress: String?
    public var relayUrl: String?
    public var relayToken: String?
    public var routePreference: RoutePreference
    public var policy: MobileClientPolicy
    public var lastSyncedAt: Date?

    public init(
        runtimeId: String,
        clientId: String,
        displayName: String,
        runtimePublicKeyB64: String,
        fingerprint: String,
        lanAddress: String? = nil,
        relayUrl: String? = nil,
        relayToken: String? = nil,
        routePreference: RoutePreference = .automatic,
        policy: MobileClientPolicy = MobileClientPolicy(),
        lastSyncedAt: Date? = nil
    ) {
        self.runtimeId = runtimeId
        self.clientId = clientId
        self.displayName = displayName
        self.runtimePublicKeyB64 = runtimePublicKeyB64
        self.fingerprint = fingerprint
        self.lanAddress = lanAddress
        self.relayUrl = relayUrl
        self.relayToken = relayToken
        self.routePreference = routePreference
        self.policy = policy
        self.lastSyncedAt = lastSyncedAt
    }

    public var mailboxId: String {
        computeRelayMailboxId(runtimeId: runtimeId, runtimePublicKeyB64: runtimePublicKeyB64)
    }
}

public struct ParsedPairingURI: Sendable, Equatable {
    public let version: Int
    public let runtimeId: String
    public let runtimePublicKey: Data
    public let runtimePublicKeyB64: String
    public let inviteId: String
    public let relayUrl: String?
    public let lanAddress: String?

    public var mailboxId: String {
        computeRelayMailboxId(runtimeId: runtimeId, runtimePublicKeyB64: runtimePublicKeyB64)
    }

    public var fingerprint: String {
        formatPublicKeyFingerprint(runtimePublicKey)
    }

    public static func parse(_ raw: String) throws -> ParsedPairingURI {
        guard let url = URL(string: raw.trimmingCharacters(in: .whitespacesAndNewlines)),
              url.scheme == "mangosteen",
              url.host == "pair",
              let fragment = url.fragment,
              !fragment.isEmpty else {
            throw NoiseError.invalidInput("不是有效的 Mangosteen 配对链接（需以 mangosteen://pair# 开头）")
        }
        var comps = URLComponents()
        comps.percentEncodedQuery = fragment
        let items = Dictionary(
            (comps.queryItems ?? []).map { ($0.name, $0.value ?? "") },
            uniquingKeysWith: { _, latest in latest }
        )
        guard items["v"] == "1" else {
            throw NoiseError.invalidInput("不支持的配对协议版本: \(items["v"] ?? "missing")")
        }
        guard let rid = items["rid"], !rid.isEmpty,
              let rpk = items["rpk"], !rpk.isEmpty,
              let inv = items["inv"], !inv.isEmpty else {
            throw NoiseError.invalidInput("配对链接缺少必要字段（rid / rpk / inv）")
        }
        let pubData = try Base64URL.decode(rpk)
        guard pubData.count == NoiseCryptoConstants.dhLen else {
            throw NoiseError.invalidKeyLength
        }
        return ParsedPairingURI(
            version: 1,
            runtimeId: rid,
            runtimePublicKey: pubData,
            runtimePublicKeyB64: rpk,
            inviteId: inv,
            relayUrl: items["relay"].flatMap { $0.isEmpty ? nil : $0 },
            lanAddress: items["lan"].flatMap { $0.isEmpty ? nil : $0 }
        )
    }
}

public enum MobileDeepLink: Sendable, Equatable {
    case pair(ParsedPairingURI)
    case openTask(runtimeId: String, projectId: String?, taskId: String, elicitationId: String?, kind: String?)
    case composeDraft(text: String, projectId: String?, runtimeId: String?)

    public static func parse(_ url: URL) -> MobileDeepLink? {
        guard url.scheme == "mangosteen" else { return nil }
        if url.host == "pair", let parsed = try? ParsedPairingURI.parse(url.absoluteString) {
            return .pair(parsed)
        }
        guard let comps = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return nil }
        let items = Dictionary(
            (comps.queryItems ?? []).map { ($0.name, $0.value ?? "") },
            uniquingKeysWith: { _, latest in latest }
        )
        if url.host == "open",
           let rid = items["rid"], !rid.isEmpty,
           let tid = items["tid"], !tid.isEmpty {
            return .openTask(
                runtimeId: rid,
                projectId: items["pid"].flatMap { $0.isEmpty ? nil : $0 },
                taskId: tid,
                elicitationId: items["eid"].flatMap { $0.isEmpty ? nil : $0 },
                kind: items["kind"].flatMap { $0.isEmpty ? nil : $0 }
            )
        }
        if url.host == "compose" {
            return .composeDraft(
                text: items["text"] ?? "",
                projectId: items["pid"].flatMap { $0.isEmpty ? nil : $0 },
                runtimeId: items["rid"].flatMap { $0.isEmpty ? nil : $0 }
            )
        }
        return nil
    }
}

public enum TaskDerivedStatus: String, Codable, Sendable {
    case needsAttention = "needs_attention"
    case checksFailed = "checks_failed"
    case reviewConcern = "review_concern"
    case readyToDeliver = "ready_to_deliver"
    case running
    case idle
    case closed

    public var attentionPriority: Int {
        switch self {
        case .needsAttention: return 0
        case .checksFailed: return 1
        case .reviewConcern: return 2
        case .readyToDeliver: return 3
        case .running: return 4
        case .idle: return 5
        case .closed: return 6
        }
    }

    public var requiresAttention: Bool {
        attentionPriority <= 3
    }
}

public struct MobileDiffStats: Codable, Sendable, Equatable {
    public let additions: Int
    public let deletions: Int
    public let filesChanged: Int

    public init(additions: Int = 0, deletions: Int = 0, filesChanged: Int = 0) {
        self.additions = additions
        self.deletions = deletions
        self.filesChanged = filesChanged
    }
}

public struct MobileTaskSummary: Codable, Sendable, Equatable {
    public let id: String
    public let title: String
    public let status: String
    public let derivedStatus: TaskDerivedStatus
    public let isRunning: Bool
    public let waitingElicitationCount: Int
    public let branch: String?
    public let attentionReason: String?
    public let diffStats: MobileDiffStats?
    public let updatedAt: Double

    public init(
        id: String,
        title: String,
        status: String = "open",
        derivedStatus: TaskDerivedStatus,
        isRunning: Bool,
        waitingElicitationCount: Int = 0,
        branch: String? = nil,
        attentionReason: String? = nil,
        diffStats: MobileDiffStats? = nil,
        updatedAt: Double
    ) {
        self.id = id
        self.title = title
        self.status = status
        self.derivedStatus = derivedStatus
        self.isRunning = isRunning
        self.waitingElicitationCount = waitingElicitationCount
        self.branch = branch
        self.attentionReason = attentionReason
        self.diffStats = diffStats
        self.updatedAt = updatedAt
    }
}

public struct MobileProjectSummary: Codable, Sendable, Equatable {
    public let id: String
    public let name: String
    public let openCount: Int
    public let attentionCount: Int
    public let runningCount: Int
    public let openTasks: [MobileTaskSummary]?
}

public struct MobileInboxItem: Codable, Sendable, Equatable {
    public let projectId: String
    public let projectName: String
    public let isGeneral: Bool
    public let task: MobileTaskSummary
    public let derivedStatus: TaskDerivedStatus
    public let isRunning: Bool
}

public struct MobileInboxSnapshot: Codable, Sendable, Equatable {
    public let attention: [MobileInboxItem]
    public let running: [MobileInboxItem]
    public let attentionCount: Int
    public let runningCount: Int

    public init(attention: [MobileInboxItem], running: [MobileInboxItem], attentionCount: Int, runningCount: Int) {
        self.attention = attention
        self.running = running
        self.attentionCount = attentionCount
        self.runningCount = runningCount
    }
}

public struct MobileSnapshotResponse: Codable, Sendable {
    public struct ClientInfo: Codable, Sendable {
        public let id: String
        public let name: String
        public let policy: MobileClientPolicy

        public init(id: String, name: String, policy: MobileClientPolicy) {
            self.id = id
            self.name = name
            self.policy = policy
        }
    }

    public let protocolVersion: Int
    public let runtimeId: String
    public let instanceNonce: String
    public let currentSeq: Int
    public let hostName: String
    public let client: ClientInfo
    public let generalWorkspace: GeneralWorkspaceSummary?
    public let projects: [MobileProjectSummary]
    public let inbox: MobileInboxSnapshot
    public let harnesses: [HarnessInfo]?
    public let activeRuns: [LiveRunSnapshot]?
    public let pendingElicitations: [PendingElicitationItem]?

    public init(
        protocolVersion: Int,
        runtimeId: String,
        instanceNonce: String,
        currentSeq: Int,
        hostName: String,
        client: ClientInfo,
        generalWorkspace: GeneralWorkspaceSummary?,
        projects: [MobileProjectSummary],
        inbox: MobileInboxSnapshot,
        harnesses: [HarnessInfo]?,
        activeRuns: [LiveRunSnapshot]?,
        pendingElicitations: [PendingElicitationItem]?
    ) {
        self.protocolVersion = protocolVersion
        self.runtimeId = runtimeId
        self.instanceNonce = instanceNonce
        self.currentSeq = currentSeq
        self.hostName = hostName
        self.client = client
        self.generalWorkspace = generalWorkspace
        self.projects = projects
        self.inbox = inbox
        self.harnesses = harnesses
        self.activeRuns = activeRuns
        self.pendingElicitations = pendingElicitations
    }
}

/// Cross-device unified inbox entry preserving strict `(runtimeId, projectId, taskId)` isolation.
public struct UnifiedInboxEntry: Identifiable, Sendable, Equatable {
    public let key: RuntimeTaskKey
    public let runtimeName: String
    public let projectName: String
    public let task: MobileTaskSummary
    public let derivedStatus: TaskDerivedStatus
    public let isRunning: Bool
    public let isRuntimeOnline: Bool

    public var id: RuntimeTaskKey { key }

    public init(
        key: RuntimeTaskKey,
        runtimeName: String,
        projectName: String,
        task: MobileTaskSummary,
        derivedStatus: TaskDerivedStatus,
        isRunning: Bool,
        isRuntimeOnline: Bool
    ) {
        self.key = key
        self.runtimeName = runtimeName
        self.projectName = projectName
        self.task = task
        self.derivedStatus = derivedStatus
        self.isRunning = isRunning
        self.isRuntimeOnline = isRuntimeOnline
    }
}

/// Merges snapshots from multiple independent Runtimes deterministically matching `src/core/inbox_triage.ts`.
/// Deduplicates strictly by `(runtimeId, projectId, taskId)` and excludes offline caches from badge count.
public func mergeCrossDeviceInbox(entries: [UnifiedInboxEntry]) -> (attention: [UnifiedInboxEntry], running: [UnifiedInboxEntry], onlineBadgeCount: Int) {
    var seen = Set<RuntimeTaskKey>()
    var attention: [UnifiedInboxEntry] = []
    var running: [UnifiedInboxEntry] = []

    for entry in entries {
        guard entry.task.status == "open", seen.insert(entry.key).inserted else { continue }
        if entry.derivedStatus.requiresAttention {
            attention.append(entry)
        } else if entry.isRunning || entry.derivedStatus == .running {
            running.append(entry)
        }
    }

    let comparator: (UnifiedInboxEntry, UnifiedInboxEntry) -> Bool = { lhs, rhs in
        if lhs.derivedStatus.attentionPriority != rhs.derivedStatus.attentionPriority {
            return lhs.derivedStatus.attentionPriority < rhs.derivedStatus.attentionPriority
        }
        if lhs.task.updatedAt != rhs.task.updatedAt {
            return lhs.task.updatedAt > rhs.task.updatedAt
        }
        if lhs.key.runtimeId != rhs.key.runtimeId { return lhs.key.runtimeId < rhs.key.runtimeId }
        if lhs.key.projectId != rhs.key.projectId { return lhs.key.projectId < rhs.key.projectId }
        return lhs.key.taskId < rhs.key.taskId
    }

    attention.sort(by: comparator)
    running.sort(by: comparator)
    let badge = attention.filter(\.isRuntimeOnline).count
    return (attention, running, badge)
}

public struct MobileRPCRequest: Sendable {
    public let method: String
    public let path: String
    public let idempotencyKey: String?
    public let bodyData: Data?

    public init(method: String, path: String, idempotencyKey: String? = nil, bodyData: Data? = nil) {
        self.method = method
        self.path = path
        self.idempotencyKey = idempotencyKey
        self.bodyData = bodyData
    }

    public static func json<Body: Encodable>(
        method: String,
        path: String,
        idempotencyKey: String? = nil,
        body: Body
    ) throws -> MobileRPCRequest {
        let data = try JSONEncoder().encode(body)
        return MobileRPCRequest(method: method, path: path, idempotencyKey: idempotencyKey, bodyData: data)
    }
}
