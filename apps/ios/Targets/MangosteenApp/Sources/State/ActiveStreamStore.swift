import Foundation
import MangosteenProtocol
import Observation

public struct LiveTraceEntry: Identifiable, Sendable, Equatable {
    public let id: String
    public let toolName: String
    public let summary: String
    public let isError: Bool
    public let at: Double

    public init(id: String, toolName: String, summary: String, isError: Bool, at: Double) {
        self.id = id
        self.toolName = toolName
        self.summary = summary
        self.isError = isError
        self.at = at
    }
}

/// Strictly isolated high-frequency streaming store (mirrors desktop `streamStore` isolation).
///
/// Incoming `run.delta` frames are buffered and flushed at ~42Hz (24ms cadence) so rapid token
/// bursts coalesce cleanly and NEVER trigger re-renders in the Home screen or project lists.
@MainActor
@Observable
final class ActiveStreamStore {
    private(set) var liveTextByRun: [String: String] = [:]
    private(set) var liveThinkingByRun: [String: String] = [:]
    private(set) var liveTracesByRun: [String: [LiveTraceEntry]] = [:]
    private(set) var livePipelineByKey: [RuntimeTaskKey: PipelinePhaseInfo] = [:]

    @ObservationIgnored private var pendingTextDeltas: [String: String] = [:]
    @ObservationIgnored private var pendingThinkingDeltas: [String: String] = [:]
    @ObservationIgnored private var flushTask: Task<Void, Never>?

    func appendDelta(runId: String, kind: String, text: String) {
        guard !text.isEmpty else { return }
        if kind == "thinking" || kind == "reasoning" {
            pendingThinkingDeltas[runId, default: ""] += text
        } else {
            pendingTextDeltas[runId, default: ""] += text
        }
        scheduleFlushIfNeeded()
    }

    func appendTrace(runId: String, entry: LiveTraceEntry) {
        var list = liveTracesByRun[runId] ?? []
        if !list.contains(where: { $0.id == entry.id }) {
            list.append(entry)
            if list.count > 80 {
                list.removeFirst(list.count - 80)
            }
            liveTracesByRun[runId] = list
        }
    }

    func setPipelinePhase(key: RuntimeTaskKey, phase: PipelinePhaseInfo?) {
        if let phase, let name = phase.phase, !name.isEmpty {
            livePipelineByKey[key] = phase
        } else {
            livePipelineByKey.removeValue(forKey: key)
        }
    }

    func clearRun(runId: String?, taskKey: RuntimeTaskKey?) {
        if let runId {
            pendingTextDeltas.removeValue(forKey: runId)
            pendingThinkingDeltas.removeValue(forKey: runId)
            liveTextByRun.removeValue(forKey: runId)
            liveThinkingByRun.removeValue(forKey: runId)
            liveTracesByRun.removeValue(forKey: runId)
        }
        if let taskKey {
            livePipelineByKey.removeValue(forKey: taskKey)
        }
    }

    func clearRuntime(_ runtimeId: String) {
        livePipelineByKey = livePipelineByKey.filter { $0.key.runtimeId != runtimeId }
    }

    func text(for runId: String?) -> String {
        guard let runId else { return "" }
        return liveTextByRun[runId] ?? ""
    }

    func thinking(for runId: String?) -> String {
        guard let runId else { return "" }
        return liveThinkingByRun[runId] ?? ""
    }

    func traces(for runId: String?) -> [LiveTraceEntry] {
        guard let runId else { return [] }
        return liveTracesByRun[runId] ?? []
    }

    private func scheduleFlushIfNeeded() {
        guard flushTask == nil else { return }
        flushTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(24))
            guard let self else { return }
            self.flushNow()
        }
    }

    private func flushNow() {
        flushTask = nil
        if !pendingTextDeltas.isEmpty {
            let batch = pendingTextDeltas
            pendingTextDeltas.removeAll(keepingCapacity: true)
            for (runId, chunk) in batch {
                liveTextByRun[runId, default: ""] += chunk
            }
        }
        if !pendingThinkingDeltas.isEmpty {
            let batch = pendingThinkingDeltas
            pendingThinkingDeltas.removeAll(keepingCapacity: true)
            for (runId, chunk) in batch {
                liveThinkingByRun[runId, default: ""] += chunk
            }
        }
    }
}
