import Foundation

// MARK: - Task Detail, Messages, Runs, Checks, Review, Delivery, Elicitation, Diff & Handoff Models

public struct GeneralWorkspaceSummary: Codable, Sendable, Equatable {
    public let id: String
    public let name: String
    public let openCount: Int
    public let attentionCount: Int
    public let runningCount: Int
    public let openTasks: [MobileTaskSummary]?
}

public struct HarnessModelOption: Codable, Sendable, Equatable, Identifiable {
    public var id: String { model }
    public let model: String
    public let label: String?
    public let provider: String?
    public let reasoningEfforts: [String]?
    public let defaultEffort: String?

    private enum CodingKeys: String, CodingKey {
        case id
        case model
        case label
        case provider
        case reasoningEfforts
        case supportedEfforts
        case defaultEffort
    }

    public init(
        model: String,
        label: String? = nil,
        provider: String? = nil,
        reasoningEfforts: [String]? = nil,
        defaultEffort: String? = nil
    ) {
        self.model = model
        self.label = label
        self.provider = provider
        self.reasoningEfforts = reasoningEfforts
        self.defaultEffort = defaultEffort
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        if let m = try container.decodeIfPresent(String.self, forKey: .model), !m.isEmpty {
            self.model = m
        } else {
            self.model = try container.decode(String.self, forKey: .id)
        }
        self.label = try container.decodeIfPresent(String.self, forKey: .label)
        self.provider = try container.decodeIfPresent(String.self, forKey: .provider)
        if let efforts = try container.decodeIfPresent([String].self, forKey: .reasoningEfforts), !efforts.isEmpty {
            self.reasoningEfforts = efforts
        } else {
            self.reasoningEfforts = try container.decodeIfPresent([String].self, forKey: .supportedEfforts)
        }
        self.defaultEffort = try container.decodeIfPresent(String.self, forKey: .defaultEffort)
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(model, forKey: .model)
        try container.encodeIfPresent(label, forKey: .label)
        try container.encodeIfPresent(provider, forKey: .provider)
        try container.encodeIfPresent(reasoningEfforts, forKey: .reasoningEfforts)
        try container.encodeIfPresent(defaultEffort, forKey: .defaultEffort)
    }

    /// Supported reasoning effort tiers, falling back to canonical model defaults when omitted.
    public var effectiveEfforts: [String] {
        if let efforts = reasoningEfforts, !efforts.isEmpty { return efforts }
        return ReasoningEffortCatalog.defaultEfforts(for: model)
    }

    /// Recommended default reasoning effort for this model.
    public var resolvedDefaultEffort: String? {
        if let def = defaultEffort, !def.isEmpty { return def }
        let efforts = effectiveEfforts
        if efforts.contains("medium") { return "medium" }
        return efforts.first
    }
}

/// Canonical model vendor identifier matching `apps/desktop/src/theme/vendor_icons.rs`.
public enum ModelVendor: String, Sendable, Equatable, Hashable, CaseIterable {
    case openAi = "openai"
    case anthropic
    case google
    case qwen
    case deepSeek = "deepseek"
    case zhipu
    case moonshot
    case miniMax = "minimax"
    case stepFun = "stepfun"
    case xiaomi
    case nvidia
    case meituan
    case tencent
    case meta
    case xai
    case mistral
    case cohere
    case antigravity
    case openRouter = "openrouter"
    case generic

    /// Asset catalog image name (`Assets.xcassets/VendorIcons/vendor_<id>`), or `nil` for generic fallback.
    public var assetName: String? {
        guard self != .generic else { return nil }
        return "vendor_\(rawValue)"
    }

    public var displayName: String {
        switch self {
        case .openAi: return "OpenAI"
        case .anthropic: return "Anthropic"
        case .google: return "Google"
        case .qwen: return "Qwen"
        case .deepSeek: return "DeepSeek"
        case .zhipu: return "Z.ai / 智谱"
        case .moonshot: return "Moonshot / Kimi"
        case .miniMax: return "MiniMax"
        case .stepFun: return "StepFun"
        case .xiaomi: return "Xiaomi MiMo"
        case .nvidia: return "NVIDIA"
        case .meituan: return "Meituan LongCat"
        case .tencent: return "Tencent Hunyuan"
        case .meta: return "Meta"
        case .xai: return "xAI"
        case .mistral: return "Mistral"
        case .cohere: return "Cohere"
        case .antigravity: return "Antigravity"
        case .openRouter: return "OpenRouter"
        case .generic: return "模型"
        }
    }

    public static func resolve(harnessId: String?, modelId: String, provider: String?) -> ModelVendor {
        let normalized = modelId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let tail = normalized.split(separator: "/").last.map(String.init) ?? normalized
        if !tail.isEmpty {
            let parts = tail.split(separator: ".").map(String.init)
            for idx in parts.indices {
                let candidate = parts[idx...].joined(separator: ".")
                if let matched = matchBareName(candidate) {
                    return matched
                }
            }
        }
        if let provider, let matched = resolveProvider(provider) {
            return matched
        }
        if let slash = normalized.firstIndex(of: "/"), slash > normalized.startIndex {
            let prefix = String(normalized[..<slash])
            if let matched = resolveProvider(prefix) {
                return matched
            }
        }
        if let hid = harnessId?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
            switch hid {
            case "codex": return .openAi
            case "agy": return .google
            case "claude", "claude-code": return .anthropic
            default: break
            }
        }
        return .generic
    }

    private static func hasPrefixBoundary(_ candidate: String, prefixes: [String], allowDigit: Bool) -> Bool {
        for prefix in prefixes where candidate.hasPrefix(prefix) {
            let rest = candidate.dropFirst(prefix.count)
            guard let first = rest.first else { return true }
            if first == "-" || first == "_" || first == "." { return true }
            if allowDigit && first.isNumber { return true }
        }
        return false
    }

    private static func matchBareName(_ candidate: String) -> ModelVendor? {
        if hasPrefixBoundary(candidate, prefixes: ["gpt", "chatgpt", "codex", "o1", "o3", "o4"], allowDigit: false) { return .openAi }
        if hasPrefixBoundary(candidate, prefixes: ["claude"], allowDigit: false) { return .anthropic }
        if hasPrefixBoundary(candidate, prefixes: ["gemini", "gemma"], allowDigit: true) { return .google }
        if candidate.hasPrefix("qwen") { return .qwen }
        if hasPrefixBoundary(candidate, prefixes: ["deepseek"], allowDigit: false) { return .deepSeek }
        if hasPrefixBoundary(candidate, prefixes: ["glm", "chatglm", "zai-glm", "zhipu-glm"], allowDigit: false) { return .zhipu }
        if hasPrefixBoundary(candidate, prefixes: ["kimi", "moonshot"], allowDigit: false) { return .moonshot }
        if hasPrefixBoundary(candidate, prefixes: ["minimax"], allowDigit: false) { return .miniMax }
        if hasPrefixBoundary(candidate, prefixes: ["step"], allowDigit: false) { return .stepFun }
        if hasPrefixBoundary(candidate, prefixes: ["mimo"], allowDigit: false) { return .xiaomi }
        if hasPrefixBoundary(candidate, prefixes: ["nemotron"], allowDigit: false) { return .nvidia }
        if hasPrefixBoundary(candidate, prefixes: ["longcat"], allowDigit: false) { return .meituan }
        if hasPrefixBoundary(candidate, prefixes: ["hunyuan"], allowDigit: false) { return .tencent }
        if hasPrefixBoundary(candidate, prefixes: ["llama", "codellama"], allowDigit: true) { return .meta }
        if hasPrefixBoundary(candidate, prefixes: ["grok"], allowDigit: false) { return .xai }
        if hasPrefixBoundary(candidate, prefixes: ["mistral", "codestral", "devstral", "magistral", "ministral", "leanstral"], allowDigit: false) { return .mistral }
        if hasPrefixBoundary(candidate, prefixes: ["command"], allowDigit: false) { return .cohere }
        return nil
    }

    private static func resolveProvider(_ provider: String) -> ModelVendor? {
        let base = provider.trimmingCharacters(in: .whitespacesAndNewlines).lowercased().split(separator: ":").first.map(String.init) ?? ""
        switch base {
        case "openai", "openai-codex": return .openAi
        case "anthropic", "claude": return .anthropic
        case "google", "google-vertex", "google-ai", "google-cloud", "vertex", "vertex-ai": return .google
        case "qwen", "alibaba", "alibaba-coding-plan", "dashscope", "aliyun": return .qwen
        case "deepseek": return .deepSeek
        case "zai", "zhipu", "z-ai", "bigmodel", "glm": return .zhipu
        case "moonshot", "moonshot-ai", "kimi": return .moonshot
        case "minimax", "minimax-cn": return .miniMax
        case "stepfun", "step": return .stepFun
        case "xiaomi", "xiaomi-mimo", "mimo": return .xiaomi
        case "nvidia", "nvidia-nim": return .nvidia
        case "meituan", "longcat": return .meituan
        case "tencent", "hunyuan": return .tencent
        case "meta", "llama": return .meta
        case "xai", "x-ai", "grok": return .xai
        case "mistral", "mistral-ai": return .mistral
        case "cohere": return .cohere
        case "antigravity", "google-antigravity": return .antigravity
        case "openrouter": return .openRouter
        default: break
        }
        let prefixes: [(String, ModelVendor)] = [
            ("minimax", .miniMax), ("xiaomi", .xiaomi), ("moonshot", .moonshot),
            ("deepseek", .deepSeek), ("mistral", .mistral), ("meta-llama", .meta),
            ("zai-org", .zhipu), ("zhipu", .zhipu), ("openrouter", .openRouter),
            ("anthropic", .anthropic), ("cohere", .cohere), ("nvidia", .nvidia),
            ("stepfun", .stepFun), ("meituan", .meituan), ("tencent", .tencent),
            ("google-", .google), ("alibaba", .qwen), ("qwen", .qwen),
        ]
        for (prefix, vendor) in prefixes where base.hasPrefix(prefix) {
            return vendor
        }
        return nil
    }
}

/// Canonical Chinese reasoning effort metadata matching `apps/desktop/src/views/composer/model_picker.rs`.
public enum ReasoningEffortCatalog {
    public static func labelZh(_ effort: String) -> String {
        switch effort.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "minimal": return "极简"
        case "low": return "低"
        case "medium": return "中"
        case "high": return "高"
        case "xhigh": return "极高"
        case "max": return "最大"
        case "ultra": return "超深度"
        case "auto": return "自动"
        default: return effort
        }
    }

    public static func descriptionZh(_ effort: String) -> String {
        switch effort.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "minimal": return "极速响应，极简思考"
        case "low": return "最快响应，轻量思考"
        case "medium": return "均衡适合大多数任务"
        case "high": return "面对复杂问题思考更久"
        case "xhigh": return "面对高难度问题更深入思考"
        case "max": return "极限深度推理分析"
        case "ultra": return "超长思考与全面推演"
        case "auto": return "由模型自动决定思考深度"
        default: return "跟随模型默认"
        }
    }

    public static func isHighEffort(_ effort: String) -> Bool {
        let lower = effort.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return lower == "high" || lower == "xhigh" || lower == "max" || lower == "ultra"
    }

    public static func defaultEfforts(for modelId: String) -> [String] {
        let lower = modelId.lowercased()
        if lower.contains("gpt-6") || lower.contains("gpt-5") || lower.contains("codex") || lower.contains("o3") || lower.contains("o4") {
            return ["low", "medium", "high", "xhigh"]
        }
        if lower.contains("claude") || lower.contains("gemini") {
            return ["low", "medium", "high"]
        }
        return []
    }
}

public struct HarnessInfo: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let name: String?
    public let available: Bool?
    public let installed: Bool?
    public let models: [HarnessModelOption]?

    private enum CodingKeys: String, CodingKey {
        case id
        case name
        case label
        case available
        case installed
        case models
    }

    public init(id: String, name: String? = nil, available: Bool? = nil, installed: Bool? = nil, models: [HarnessModelOption]? = nil) {
        self.id = id
        self.name = name
        self.available = available
        self.installed = installed
        self.models = models
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try container.decode(String.self, forKey: .id)
        if let n = try container.decodeIfPresent(String.self, forKey: .name), !n.isEmpty {
            self.name = n
        } else {
            self.name = try container.decodeIfPresent(String.self, forKey: .label)
        }
        let installedVal = try container.decodeIfPresent(Bool.self, forKey: .installed)
        self.installed = installedVal
        self.available = try container.decodeIfPresent(Bool.self, forKey: .available) ?? installedVal
        self.models = try container.decodeIfPresent([HarnessModelOption].self, forKey: .models)
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(id, forKey: .id)
        try container.encodeIfPresent(name, forKey: .name)
        try container.encodeIfPresent(available, forKey: .available)
        try container.encodeIfPresent(installed, forKey: .installed)
        try container.encodeIfPresent(models, forKey: .models)
    }
}

public struct ModelTarget: Codable, Sendable, Equatable {
    public let harness: String
    public let model: String
    public let reasoningEffort: String?

    public init(harness: String, model: String, reasoningEffort: String? = nil) {
        self.harness = harness
        self.model = model
        self.reasoningEffort = reasoningEffort
    }
}

public struct DriverCapabilities: Codable, Sendable, Equatable {
    public let steerMode: String
    public let tokenStreaming: Bool
    public let nativeResume: Bool
}

public struct LiveRunSnapshot: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let taskId: String
    public let projectId: String?
    public let action: String
    public let harness: String
    public let model: String
    public let effectiveModel: String?
    public let status: String
    public let startedAt: Double
    public let durationMs: Double?
    public let capabilities: DriverCapabilities?
    public let waitingElicitationCount: Int?
}

public struct PipelinePhaseInfo: Codable, Sendable, Equatable {
    public let phase: String?
    public let checkName: String?
    public let startedAt: Double?

    public init(phase: String?, checkName: String?, startedAt: Double?) {
        self.phase = phase
        self.checkName = checkName
        self.startedAt = startedAt
    }
}

public struct SandboxPreviewInfo: Codable, Sendable, Equatable {
    public let state: String
    public let port: Int?
    public let url: String?
    public let command: String?
    public let error: String?
}

public struct TaskWorktreeState: Codable, Sendable, Equatable {
    public let enabled: Bool
    public let branchMode: String?
    public let branchOwned: Bool?
    public let path: String?
    public let branch: String?
    public let baseBranch: String?
    public let baseHead: String?
    public let setupStatus: String?
}

public struct AttachmentMeta: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let name: String
    public let mimeType: String?
    public let size: Int?
    public let isImage: Bool?
}

public struct TaskMessageStepSummary: Codable, Sendable, Equatable {
    public let thinkingMs: Double?
    public let readFiles: Int
    public let editedFiles: [String]
    public let editedFilesCount: Int?
    public let commandsRun: Int
    public let commandsFailed: Int
    public let totalTools: Int
}

public struct TaskMessageBlock: Codable, Sendable, Equatable {
    public let kind: String
    public let summary: TaskMessageStepSummary?
    public let text: String?
    public let commentary: Bool?
    public let callId: String?
    public let title: String?
    public let answerSummary: String?
    public let durationMs: Double?
}

public struct ConsultationRecommendation: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let title: String
    public let detail: String?
    public let files: [String]?
}

public struct TaskConsultationReport: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let oracleHarness: String
    public let oracleModel: String
    public let question: String
    public let summary: String
    public let markdown: String
    public let recommendations: [ConsultationRecommendation]?
    public let consultedCodeTreeHash: String?
    public let consultedAt: Double
}

public struct TaskCheckResult: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let checkId: String
    public let name: String
    public let command: String
    public let passed: Bool
    public let outcome: String?
    public let skipped: Bool?
    public let skipReason: String?
    public let reusedFromRun: Bool?
    public let exitCode: Int?
    public let timedOut: Bool?
    public let durationMs: Double
    public let outputPreview: String?
    public let ranAt: Double
}

public struct TaskChecksSnapshot: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let ranAt: Double
    public let codeTreeHash: String?
    public let allPassed: Bool
    public let partial: Bool?
    public let applicableCount: Int?
    public let results: [TaskCheckResult]
}

public struct ReviewFinding: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let severity: String
    public let title: String
    public let detail: String?
    public let files: [String]?
    public let suggestion: String?
    public let disposition: String?
    public let waivedReason: String?
}

public struct ReviewEvidence: Codable, Sendable, Equatable {
    public let coverage: String
    public let baselineHead: String?
    public let scope: String?
}

public struct ReviewReport: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let reviewerHarness: String
    public let reviewerModel: String
    public let verdict: String
    public let summary: String
    public let markdown: String
    public let verificationNote: String?
    public let findings: [ReviewFinding]?
    public let reviewedCodeTreeHash: String?
    public let reviewedAt: Double
    public let evidence: ReviewEvidence?
}

public struct ElicitationOption: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String { value }
    public let value: String
    public let label: String
    public let description: String?
    public let recommended: Bool?
}

public enum ElicitationDefaultValue: Codable, Sendable, Equatable, Hashable {
    case string(String)
    case number(Double)
    case bool(Bool)
    case stringArray([String])

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if let v = try? container.decode(Bool.self) { self = .bool(v); return }
        if let v = try? container.decode(Double.self) { self = .number(v); return }
        if let v = try? container.decode(String.self) { self = .string(v); return }
        if let v = try? container.decode([String].self) { self = .stringArray(v); return }
        throw DecodingError.typeMismatch(
            ElicitationDefaultValue.self,
            DecodingError.Context(codingPath: decoder.codingPath, debugDescription: "Unsupported defaultValue")
        )
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .string(let s): try container.encode(s)
        case .number(let n): try container.encode(n)
        case .bool(let b): try container.encode(b)
        case .stringArray(let arr): try container.encode(arr)
        }
    }
}

public struct ElicitationField: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String { key }
    public let key: String
    public let kind: String
    public let header: String?
    public let title: String
    public let description: String?
    public let required: Bool
    public let options: [ElicitationOption]?
    public let defaultValue: ElicitationDefaultValue?
    public let customFieldKey: String?
    public let customPlaceholder: String?
    public let customReplacesSelection: Bool?
    public let secret: Bool?
    public let minLength: Int?
    public let maxLength: Int?
    public let minItems: Int?
    public let maxItems: Int?
    public let minimum: Double?
    public let maximum: Double?
    public let integer: Bool?
}

public struct PendingElicitationItem: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String { elicitationId }
    public let elicitationId: String
    public let runId: String
    public let root: String?
    public let projectId: String?
    public let taskId: String
    public let action: String
    public let harness: String
    public let toolCallId: String?
    public let mode: String?
    public let source: String?
    public let url: String?
    public let serverName: String?
    public let message: String
    public let fields: [ElicitationField]
    public let requestedAt: Double
}

public struct RecentlyResolvedElicitation: Codable, Sendable, Equatable, Hashable {
    public let elicitationId: String
    public let runId: String
    public let taskId: String
    public let message: String
    public let action: String
    public let source: String
    public let resolvedAt: Double
    public let resolvedBy: String?
}

public struct ElicitationStatusResponse: Codable, Sendable, Equatable {
    public let status: String
    public let projectId: String?
    public let item: PendingElicitationItem?
    public let resolved: RecentlyResolvedElicitation?
}

public struct TaskMessage: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let role: String
    public let at: Double
    public let text: String
    public let mode: String?
    public let runId: String?
    public let harness: String?
    public let model: String?
    public let effectiveModel: String?
    public let attachments: [AttachmentMeta]?
    public let slashCommand: String?
    public let stepsSummary: TaskMessageStepSummary?
    public let blocks: [TaskMessageBlock]?
    public let reviewReport: ReviewReport?
    public let consultation: TaskConsultationReport?
    public let checksSnapshot: TaskChecksSnapshot?
    public let questions: [ElicitationField]?
}

public struct QueuedTurn: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let createdAt: Double
    public let text: String
    public let mode: String
    public let slashCommand: String?
}

public struct RunCostSummary: Codable, Sendable, Equatable {
    public let apiCostUsd: Double
    public let equivalentCostUsd: Double
    public let billingMode: String
}

public struct AgentRunRecord: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let taskId: String
    public let action: String
    public let harness: String
    public let model: String
    public let effectiveModel: String?
    public let status: String
    public let startedAt: Double
    public let endedAt: Double?
    public let exitCode: Int?
    public let durationMs: Double
    public let failureCategory: String?
    public let errorSummary: String?
    public let turnsCount: Int?
    public let toolCallsCount: Int?
    public let toolErrorCount: Int?
    public let codeChanged: Bool?
    public let rewound: Bool?
    public let cost: RunCostSummary?
}

public struct TaskPrLink: Codable, Sendable, Equatable {
    public let provider: String
    public let repo: String
    public let number: Int
    public let url: String
    public let title: String
    public let headBranch: String
    public let baseBranch: String
    public let state: String
    public let ciStatus: String?
}

public struct TaskDeliveryState: Codable, Sendable, Equatable {
    public let deliveredAt: Double
    public let mode: String
    public let commitHash: String?
    public let shortHash: String?
    public let commitMessage: String?
    public let targetBranch: String?
    public let filesCount: Int?
    public let pushedToRemote: Bool?
    public let pr: TaskPrLink?
}

public struct TaskState: Codable, Sendable, Equatable {
    public let id: String
    public let title: String
    public let status: String
    public let pinned: Bool?
    public let revision: Int
    public let mode: String
    public let tier: String
    public let worktree: TaskWorktreeState
    public let messages: [TaskMessage]
    public let queuedTurns: [QueuedTurn]
    public let runs: [AgentRunRecord]
    public let latestChecks: TaskChecksSnapshot?
    public let latestReview: ReviewReport?
    public let delivery: TaskDeliveryState?
    public let attachments: [AttachmentMeta]
    public let attentionReason: String?
    public let createdAt: Double
    public let updatedAt: Double
    public let closedAt: Double?
}

public struct TaskDetail: Codable, Sendable, Equatable {
    public let recoveryTarget: ModelTarget?
    public let state: TaskState
    public let derivedStatus: TaskDerivedStatus
    public let planMarkdown: String?
    public let diffStats: MobileDiffStats
    public let checksStale: Bool
    public let reviewStale: Bool
    public let behindCommits: Int?
    public let currentCodeTreeHash: String?
    public let isRunning: Bool
    public let waitingElicitationCount: Int
}

public struct TaskDetailResponse: Codable, Sendable, Equatable {
    public let detail: TaskDetail
    public let activeRun: LiveRunSnapshot?
    public let activeOracleRun: LiveRunSnapshot?
    public let pipelinePhase: PipelinePhaseInfo?
    public let preview: SandboxPreviewInfo?
}

public struct TaskListResponse: Codable, Sendable, Equatable {
    public let items: [MobileTaskSummary]
}

public struct ChangedFile: Codable, Sendable, Equatable, Identifiable {
    public var id: String { path }
    public let path: String
    public let status: String
    public let staged: Bool?
    public let unstaged: Bool?
    public let additions: Int?
    public let deletions: Int?
}

public struct GitObservation: Codable, Sendable, Equatable {
    public let isGitRepo: Bool
    public let head: String?
    public let dirty: Bool
    public let files: [ChangedFile]
    public let diff: String
    public let diffBytes: Int?
    public let diffTruncated: Bool?
    public let binaryFiles: [String]?
}

public struct TaskDiffResponse: Codable, Sendable, Equatable {
    public let taskId: String
    public let isWorktree: Bool
    public let branch: String?
    public let baseBranch: String?
    public let behindCommits: Int?
    public let mainDirty: Bool?
    public let observation: GitObservation
    public let diffStats: MobileDiffStats
    public let hasOriginRemote: Bool?
    public let remoteProvider: String?
    public let remoteRepo: String?
    public let suggestedCommitMessage: String
    public let suggestedPrTitle: String
}

public struct ProjectBranchItem: Codable, Sendable, Equatable, Identifiable {
    public var id: String { refName }
    public let name: String
    public let refName: String
    public let source: String
    public let isCurrent: Bool
    public let isDefault: Bool
}

public struct ProjectBranchesResponse: Codable, Sendable, Equatable {
    public let isGitRepo: Bool
    public let currentBranch: String?
    public let defaultBranch: String?
    public let local: [ProjectBranchItem]
    public let remote: [ProjectBranchItem]
}

public struct DeliverySuggestResponse: Codable, Sendable, Equatable {
    public let subject: String
    public let body: String
    public let prBody: String
    public let source: String
    public let model: String?
}

public struct WorktreeOverlapItem: Codable, Sendable, Equatable {
    public let taskId: String
    public let taskTitle: String?
    public let files: [String]?
}

public struct WorktreeOverlapsResponse: Codable, Sendable, Equatable {
    public let overlaps: [String: [WorktreeOverlapItem]]
}

public struct RunTraceEventItem: Codable, Sendable, Equatable, Identifiable {
    public var id: Int { seq }
    public let seq: Int
    public let ts: Double
    public let type: String
    public let turnIndex: Int?
    public let callId: String?
    public let toolName: String?
    public let category: String?
    public let summary: String?
    public let inputText: String?
    public let output: String?
    public let isError: Bool?
    public let exitCode: Int?
    public let durationMs: Double?
    public let text: String?
    public let message: String?
}

public struct RunTraceResponse: Codable, Sendable, Equatable {
    public let events: [RunTraceEventItem]
    public let truncated: Bool?
}

public struct RunLogResponse: Codable, Sendable, Equatable {
    public let log: String
}

public struct CheckLogResponse: Codable, Sendable, Equatable {
    public let log: String
}

public struct TaskHandoffPreview: Codable, Sendable, Equatable {
    public let sourceTaskId: String
    public let sourceTaskTitle: String
    public let suggestedTitle: String
    public let briefMarkdown: String
    public let sourceBranch: String?
    public let baseBranch: String?
    public let isGitRepo: Bool
    public let isGeneral: Bool
    public let isDirty: Bool
    public let canCarryCurrentBranch: Bool
    public let canCarryCurrentState: Bool
    public let hasPlan: Bool
    public let diffStats: MobileDiffStats
}

public struct TaskHandoffPreviewResponse: Codable, Sendable, Equatable {
    public let preview: TaskHandoffPreview
}

public struct TaskHandoffCreateResponse: Codable, Sendable, Equatable {
    public let detail: TaskDetail
}

public struct TaskCreateResponse: Codable, Sendable, Equatable {
    public let detail: TaskDetail
}

public struct TaskDetailOnlyResponse: Codable, Sendable, Equatable {
    public let detail: TaskDetail
}

public struct RepoFilePreviewResponse: Codable, Sendable, Equatable {
    public let path: String?
    public let content: String?
    public let truncated: Bool?
    public let isBinary: Bool?
}

public struct UploadAttachmentsResponse: Codable, Sendable, Equatable {
    public let attachments: [AttachmentMeta]
}

public struct MobileNotificationCategories: Codable, Sendable, Equatable {
    public var approval: Bool
    public var failure: Bool
    public var finished: Bool

    public init(approval: Bool = true, failure: Bool = true, finished: Bool = false) {
        self.approval = approval
        self.failure = failure
        self.finished = finished
    }
}

public struct MobileNotificationPrefsResponse: Codable, Sendable, Equatable {
    public let barkConfigured: Bool
    public let barkEncrypted: Bool
    public let categories: MobileNotificationCategories
}

public struct IdempotencyLookupResponse: Codable, Sendable, Equatable {
    public let found: Bool
    public let state: String?
    public let status: Int?
}

public struct SandboxPreviewResponse: Codable, Sendable, Equatable {
    public let preview: SandboxPreviewInfo
}
