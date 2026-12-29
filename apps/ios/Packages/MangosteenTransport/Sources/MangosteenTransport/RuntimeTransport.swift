import Foundation
import MangosteenCrypto
import MangosteenProtocol

public enum TransportRouteKind: String, Sendable, Equatable {
    case lanDirect = "局域网直连"
    case blindRelay = "加密中继"
}

public enum TransportConnectionState: Sendable, Equatable {
    case offline(reason: String?)
    case connecting
    case online(route: TransportRouteKind, rttMs: Int?)
    case revoked(reason: String)

    public var isOnline: Bool {
        if case .online = self { return true }
        return false
    }

    public var isRevoked: Bool {
        if case .revoked = self { return true }
        return false
    }
}

public enum TransportIncomingEvent: Sendable {
    case event(seq: Int?, instanceNonce: String, rawJSON: Data)
    case caughtUp(instanceNonce: String, currentSeq: Int)
    case resyncRequired(reason: String, instanceNonce: String, currentSeq: Int)
    case authRevoked(reason: String)
}

public enum TransportError: Error, LocalizedError, Sendable {
    case notConnected
    case serverRejected(code: String, message: String)
    case remoteError(status: Int, message: String)
    case pubkeyMismatch
    case noAvailableRoute
    case cancelled

    public var errorDescription: String? {
        switch self {
        case .notConnected: return "尚未连接到开发设备"
        case .serverRejected(_, let message): return message
        case .remoteError(let status, let message): return "请求失败 (\(status))：\(message)"
        case .pubkeyMismatch: return "设备公钥与二维码不匹配，已中止连接以防中间人攻击"
        case .noAvailableRoute: return "没有可用的局域网或中继连接路径"
        case .cancelled: return "连接已取消"
        }
    }

    public var serverCode: String? {
        if case .serverRejected(let code, _) = self { return code }
        return nil
    }
}

/// Pluggable transport seam allowing Mangosteen iOS to run over `NoiseWebSocketTransport`
/// against Bun `hub-v1.2.0` today, and swap cleanly to `IrohRustTransport` (UniFFI) in v2
/// without modifying a single SwiftUI screen or local storage layer.
public protocol RuntimeTransport: Sendable {
    func connect() async throws
    func disconnect() async
    func request<Res: Decodable & Sendable>(_ rpc: MobileRPCRequest) async throws -> Res
    func resumeEvents(instanceNonce: String?, sinceSeq: Int?) async throws
    func ping() async throws -> Int
    var stateStream: AsyncStream<TransportConnectionState> { get }
    var eventStream: AsyncStream<TransportIncomingEvent> { get }
}

public enum TransportRouting {
    /// Builds ordered candidate WebSocket endpoints honoring `routePreference` and optional
    /// Bonjour-discovered LAN override plus last-working route preference.
    public static func candidateRoutes(
        record: PairedRuntimeRecord,
        discoveredLanAddress: String? = nil,
        preferredRoute: TransportRouteKind? = nil
    ) -> [(TransportRouteKind, URL)] {
        var lanUrl: URL?
        let lanCandidate = (discoveredLanAddress?.isEmpty == false ? discoveredLanAddress : nil) ?? record.lanAddress
        if let lan = lanCandidate, !lan.isEmpty {
            let normalized = lan.hasPrefix("ws://") || lan.hasPrefix("wss://") ? lan : "ws://\(lan)/ws/mobile"
            lanUrl = URL(string: normalized)
        }

        var relayUrl: URL?
        if record.routePreference == .automatic, let relay = record.relayUrl, !relay.isEmpty {
            let wsBase = relay
                .replacingOccurrences(of: "https://", with: "wss://")
                .replacingOccurrences(of: "http://", with: "ws://")
                .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            var comps = URLComponents(string: "\(wsBase)/client")
            var items = [URLQueryItem(name: "mailbox", value: record.mailboxId)]
            if let token = record.relayToken, !token.isEmpty {
                items.append(URLQueryItem(name: "token", value: token))
            }
            comps?.queryItems = items
            relayUrl = comps?.url
        }

        var routes: [(TransportRouteKind, URL)] = []
        if preferredRoute == .blindRelay, let r = relayUrl {
            routes.append((.blindRelay, r))
            if let l = lanUrl { routes.append((.lanDirect, l)) }
        } else {
            if let l = lanUrl { routes.append((.lanDirect, l)) }
            if let r = relayUrl { routes.append((.blindRelay, r)) }
        }
        return routes
    }
}

public enum TransportChunking {
    /// Keep individual encrypted JSON frames safely below Noise's 65,519-byte plaintext limit.
    public static let maxSinglePayloadBytes = 44 * 1024
    public static let chunkBytes = 32 * 1024

    public static func splitOutgoingRequest(reqId: String, jsonData: Data) throws -> [Data] {
        if jsonData.count <= maxSinglePayloadBytes {
            return [jsonData]
        }
        let total = Int(ceil(Double(jsonData.count) / Double(chunkBytes)))
        var envelopes: [Data] = []
        envelopes.reserveCapacity(total)
        for index in 0..<total {
            let start = index * chunkBytes
            let end = min(start + chunkBytes, jsonData.count)
            let slice = jsonData[start..<end]
            let obj: [String: Any] = [
                "type": "rpc_req_chunk",
                "reqId": reqId,
                "index": index,
                "total": total,
                "dataB64": slice.base64EncodedString(),
            ]
            envelopes.append(try JSONSerialization.data(withJSONObject: obj))
        }
        return envelopes
    }
}

private func frameWire(_ tag: MobileWireTag, body: Data) -> Data {
    var out = Data(capacity: 1 + body.count)
    out.append(tag.rawValue)
    out.append(body)
    return out
}

private struct WireControlError: Decodable {
    let code: String
    let message: String
}

/// Handles single-use `Noise_XX` QR pairing over LAN or Blind Relay, yielding the 6-digit SAS code
/// after cryptographically verifying the server static public key against the QR code's `rpk`.
public actor NoisePairingClient {
    public struct PairingOutcome: Sendable {
        public let clientId: String
        public let runtimeId: String
        public let hostName: String
        public let policy: MobileClientPolicy
    }

    private let invite: ParsedPairingURI
    private let clientKeys: X25519KeyPair
    private let clientName: String
    private let relayToken: String?

    public init(
        invite: ParsedPairingURI,
        clientKeys: X25519KeyPair,
        clientName: String,
        relayToken: String? = nil
    ) {
        self.invite = invite
        self.clientKeys = clientKeys
        self.clientName = clientName
        self.relayToken = relayToken
    }

    private func candidateUrls() -> [URL] {
        var urls: [URL] = []
        if let lan = invite.lanAddress, !lan.isEmpty,
           let url = URL(string: lan.hasPrefix("ws") ? lan : "ws://\(lan)/ws/mobile") {
            urls.append(url)
        }
        if let relay = invite.relayUrl, !relay.isEmpty {
            let wsBase = relay
                .replacingOccurrences(of: "https://", with: "wss://")
                .replacingOccurrences(of: "http://", with: "ws://")
                .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            var comps = URLComponents(string: "\(wsBase)/client")
            var items = [URLQueryItem(name: "mailbox", value: invite.mailboxId)]
            if let token = relayToken, !token.isEmpty {
                items.append(URLQueryItem(name: "token", value: token))
            }
            comps?.queryItems = items
            if let url = comps?.url { urls.append(url) }
        }
        return urls
    }

    public enum PairingStep: Sendable {
        case sasReady(String)
        case approved(PairingOutcome)
    }

    public nonisolated func pairStream() -> AsyncThrowingStream<PairingStep, Error> {
        AsyncThrowingStream { continuation in
            let task = Task {
                do {
                    let outcome = try await self.pair { code in
                        continuation.yield(.sasReady(code))
                    }
                    continuation.yield(.approved(outcome))
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in
                task.cancel()
            }
        }
    }

    public func pair(onSasReady: @Sendable (String) async -> Void) async throws -> PairingOutcome {
        let urls = candidateUrls()
        guard !urls.isEmpty else { throw TransportError.noAvailableRoute }
        var lastError: Error = TransportError.noAvailableRoute

        for url in urls {
            do {
                return try await pairVia(url: url, onSasReady: onSasReady)
            } catch let err as TransportError {
                // Server rejections (expired/used invite, pubkey mismatch) must fail fast without retrying another route.
                if case .serverRejected = err { throw err }
                if case .pubkeyMismatch = err { throw err }
                lastError = err
            } catch {
                lastError = error
            }
        }
        throw lastError
    }

    private func pairVia(url: URL, onSasReady: @Sendable (String) async -> Void) async throws -> PairingOutcome {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 10
        let session = URLSession(configuration: config)
        let task = session.webSocketTask(with: url)
        task.resume()
        defer { task.cancel(with: .normalClosure, reason: nil) }

        let hs = try NoiseHandshake(pattern: .xx, role: .initiator, localStatic: clientKeys)
        let p1 = try JSONSerialization.data(withJSONObject: [
            "inviteId": invite.inviteId,
            "clientName": clientName,
        ])
        let m1 = try hs.writeMessage(payload: p1)
        try await task.send(.data(frameWire(.pairHandshake, body: m1.message)))

        let msg2Raw = try await receiveBinary(from: task)
        guard let tag2 = msg2Raw.first else { throw TransportError.notConnected }
        if tag2 == MobileWireTag.controlError.rawValue {
            let err = try JSONDecoder().decode(WireControlError.self, from: msg2Raw.dropFirst())
            throw TransportError.serverRejected(code: err.code, message: err.message)
        }
        guard tag2 == MobileWireTag.pairHandshake.rawValue else {
            throw TransportError.serverRejected(code: "invalid_frame", message: "握手响应帧类型异常")
        }

        _ = try hs.readMessage(Data(msg2Raw.dropFirst()))
        guard hs.remoteStaticPublicKey == invite.runtimePublicKey else {
            throw TransportError.pubkeyMismatch
        }

        let p3 = try JSONSerialization.data(withJSONObject: ["clientName": clientName])
        let m3 = try hs.writeMessage(payload: p3)
        guard let transport = m3.transport else { throw TransportError.notConnected }
        try await task.send(.data(frameWire(.pairHandshake, body: m3.message)))

        let sas = try transport.sasCode()
        await onSasReady(sas)

        while true {
            let frame = try await receiveBinary(from: task)
            guard let tag = frame.first else { throw TransportError.notConnected }
            if tag == MobileWireTag.controlError.rawValue {
                let err = try JSONDecoder().decode(WireControlError.self, from: frame.dropFirst())
                throw TransportError.serverRejected(code: err.code, message: err.message)
            }
            guard tag == MobileWireTag.transport.rawValue else { continue }
            let pt = try transport.decrypt(Data(frame.dropFirst()))
            guard let obj = try JSONSerialization.jsonObject(with: pt) as? [String: Any],
                  let type = obj["type"] as? String else { continue }
            if type == "pair_approved" {
                let clientId = obj["clientId"] as? String ?? ""
                let runtimeId = obj["runtimeId"] as? String ?? invite.runtimeId
                let hostName = obj["hostName"] as? String ?? "Mangosteen"
                let policyData = try JSONSerialization.data(withJSONObject: obj["policy"] ?? [:])
                let policy = (try? JSONDecoder().decode(MobileClientPolicy.self, from: policyData)) ?? MobileClientPolicy()
                return PairingOutcome(clientId: clientId, runtimeId: runtimeId, hostName: hostName, policy: policy)
            }
            if type == "pair_rejected" {
                let reason = obj["reason"] as? String ?? "电脑端已拒绝此配对请求"
                throw TransportError.serverRejected(code: "pair_rejected", message: reason)
            }
        }
    }

    private func receiveBinary(from task: URLSessionWebSocketTask) async throws -> Data {
        switch try await task.receive() {
        case .data(let data): return data
        case .string(let text): return Data(text.utf8)
        @unknown default: throw TransportError.notConnected
        }
    }
}

/// Concrete `RuntimeTransport` connecting to existing Mangosteen Bun `hub-v1.2.0`
/// via `Noise_IK_25519_AESGCM_SHA256` over LAN direct (`/ws/mobile`) or ECS Blind Relay.
public actor NoiseWebSocketTransport: RuntimeTransport {
    private var record: PairedRuntimeRecord
    private var discoveredLanAddress: String?
    private var lastWorkingRoute: TransportRouteKind?
    private let clientKeys: X25519KeyPair
    private let appVersion: String
    private let urlSession: URLSession
    private var webSocket: URLSessionWebSocketTask?
    private var transport: NoiseTransport?
    private var receiveLoopTask: Task<Void, Never>?
    private var reqCounter = 0
    private var pendingRpcs: [String: CheckedContinuation<(Int, Data), Error>] = [:]
    private var chunkBuffers: [String: (total: Int, parts: [Int: Data])] = [:]
    private var pendingPing: CheckedContinuation<Int, Error>?
    private var pingStartedAt: Date?

    private let stateContinuation: AsyncStream<TransportConnectionState>.Continuation
    public nonisolated let stateStream: AsyncStream<TransportConnectionState>

    private let eventContinuation: AsyncStream<TransportIncomingEvent>.Continuation
    public nonisolated let eventStream: AsyncStream<TransportIncomingEvent>

    public init(
        record: PairedRuntimeRecord,
        clientKeys: X25519KeyPair,
        discoveredLanAddress: String? = nil,
        appVersion: String = "0.1.0"
    ) {
        self.record = record
        self.discoveredLanAddress = discoveredLanAddress
        self.clientKeys = clientKeys
        self.appVersion = appVersion
        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = 12
        self.urlSession = URLSession(configuration: config)
        (self.stateStream, self.stateContinuation) = AsyncStream.makeStream(of: TransportConnectionState.self)
        (self.eventStream, self.eventContinuation) = AsyncStream.makeStream(of: TransportIncomingEvent.self)
    }

    public func updateRecord(_ updated: PairedRuntimeRecord, discoveredLanAddress: String? = nil) {
        self.record = updated
        if let lan = discoveredLanAddress {
            self.discoveredLanAddress = lan
        }
    }

    public func connect() async throws {
        await disconnect(emitOffline: false)
        stateContinuation.yield(.connecting)

        let routes = TransportRouting.candidateRoutes(
            record: record,
            discoveredLanAddress: discoveredLanAddress,
            preferredRoute: lastWorkingRoute
        )
        guard !routes.isEmpty else {
            stateContinuation.yield(.offline(reason: "未配置可用连接路径"))
            throw TransportError.noAvailableRoute
        }

        let serverPub = try Base64URL.decode(record.runtimePublicKeyB64)
        var lastError: Error = TransportError.noAvailableRoute

        for (kind, url) in routes {
            do {
                let started = Date()
                let ws = urlSession.webSocketTask(with: url)
                ws.resume()

                let hs = try NoiseHandshake(
                    pattern: .ik,
                    role: .initiator,
                    localStatic: clientKeys,
                    remoteStaticPublicKey: serverPub
                )
                let m1Payload = try JSONSerialization.data(withJSONObject: [
                    "appVersion": appVersion,
                    "deviceName": "iPhone",
                ])
                let m1 = try hs.writeMessage(payload: m1Payload)
                try await ws.send(.data(frameWire(.sessionHandshake, body: m1.message)))

                let rawReply: Data
                switch try await ws.receive() {
                case .data(let d): rawReply = d
                case .string(let s): rawReply = Data(s.utf8)
                @unknown default: throw TransportError.notConnected
                }

                guard let tag = rawReply.first else { throw TransportError.notConnected }
                if tag == MobileWireTag.controlError.rawValue {
                    let err = try JSONDecoder().decode(WireControlError.self, from: rawReply.dropFirst())
                    ws.cancel(with: .normalClosure, reason: nil)
                    if err.code == "client_revoked" {
                        stateContinuation.yield(.revoked(reason: err.message))
                        eventContinuation.yield(.authRevoked(reason: err.message))
                        throw TransportError.serverRejected(code: err.code, message: err.message)
                    }
                    throw TransportError.serverRejected(code: err.code, message: err.message)
                }

                guard tag == MobileWireTag.sessionHandshake.rawValue else {
                    ws.cancel(with: .normalClosure, reason: nil)
                    throw TransportError.serverRejected(code: "invalid_frame", message: "握手响应帧异常")
                }

                let r2 = try hs.readMessage(Data(rawReply.dropFirst()))
                guard let tx = r2.transport else { throw TransportError.notConnected }

                self.webSocket = ws
                self.transport = tx
                self.lastWorkingRoute = kind
                let rttMs = Int(Date().timeIntervalSince(started) * 1000)
                stateContinuation.yield(.online(route: kind, rttMs: rttMs))
                startReceiveLoop(ws: ws)
                return
            } catch let err as TransportError {
                if case .serverRejected(let code, _) = err, code == "client_revoked" {
                    throw err
                }
                lastError = err
            } catch {
                lastError = error
            }
        }

        stateContinuation.yield(.offline(reason: lastError.localizedDescription))
        throw lastError
    }

    public func disconnect() async {
        await disconnect(emitOffline: true)
    }

    private func disconnect(emitOffline: Bool) async {
        receiveLoopTask?.cancel()
        receiveLoopTask = nil
        webSocket?.cancel(with: .normalClosure, reason: nil)
        webSocket = nil
        transport = nil
        let pending = pendingRpcs
        pendingRpcs.removeAll()
        for cont in pending.values {
            cont.resume(throwing: TransportError.notConnected)
        }
        chunkBuffers.removeAll()
        if let pingCont = pendingPing {
            pendingPing = nil
            pingCont.resume(throwing: TransportError.notConnected)
        }
        if emitOffline {
            stateContinuation.yield(.offline(reason: nil))
        }
    }

    public func request<Res: Decodable & Sendable>(_ rpc: MobileRPCRequest) async throws -> Res {
        let (_, bodyData) = try await requestRaw(rpc)
        return try JSONDecoder().decode(Res.self, from: bodyData)
    }

    public func requestVoid(_ rpc: MobileRPCRequest) async throws {
        _ = try await requestRaw(rpc)
    }

    public func requestRaw(_ rpc: MobileRPCRequest) async throws -> (status: Int, data: Data) {
        guard let ws = webSocket, let tx = transport else {
            throw TransportError.notConnected
        }
        reqCounter += 1
        let reqId = "ios-\(reqCounter)"
        var payload: [String: Any] = [
            "type": "rpc_req",
            "reqId": reqId,
            "method": rpc.method,
            "path": rpc.path,
        ]
        if let key = rpc.idempotencyKey {
            payload["idempotencyKey"] = key
        }
        if let bodyData = rpc.bodyData {
            payload["body"] = try JSONSerialization.jsonObject(with: bodyData)
        }

        let json = try JSONSerialization.data(withJSONObject: payload)
        let outgoingFrames = try TransportChunking.splitOutgoingRequest(reqId: reqId, jsonData: json)
        let encryptedFrames = try outgoingFrames.map { try tx.encrypt($0) }

        let (status, bodyData) = try await withCheckedThrowingContinuation { (cont: CheckedContinuation<(Int, Data), Error>) in
            pendingRpcs[reqId] = cont
            Task {
                do {
                    for ct in encryptedFrames {
                        try await ws.send(.data(frameWire(.transport, body: ct)))
                    }
                } catch {
                    self.failRpc(reqId: reqId, error: error)
                }
            }
        }

        guard (200..<300).contains(status) else {
            let readable = extractRemoteErrorMessage(bodyData) ?? "HTTP \(status)"
            throw TransportError.remoteError(status: status, message: readable)
        }
        return (status, bodyData)
    }

    private func extractRemoteErrorMessage(_ bodyData: Data) -> String? {
        if let obj = try? JSONSerialization.jsonObject(with: bodyData) as? [String: Any] {
            if let err = obj["error"] as? [String: Any], let msg = err["message"] as? String {
                return msg
            }
            if let msg = obj["message"] as? String {
                return msg
            }
        }
        return String(data: bodyData, encoding: .utf8)
    }

    public func resumeEvents(instanceNonce: String?, sinceSeq: Int?) async throws {
        guard let ws = webSocket, let tx = transport else { throw TransportError.notConnected }
        var obj: [String: Any] = ["type": "stream_resume"]
        if let instanceNonce { obj["instanceNonce"] = instanceNonce }
        if let sinceSeq { obj["sinceSeq"] = sinceSeq }
        let ct = try tx.encrypt(try JSONSerialization.data(withJSONObject: obj))
        try await ws.send(.data(frameWire(.transport, body: ct)))
    }

    public func ping() async throws -> Int {
        guard let ws = webSocket, let tx = transport else { throw TransportError.notConnected }
        let now = Date()
        pingStartedAt = now
        let ct = try tx.encrypt(try JSONSerialization.data(withJSONObject: ["type": "ping", "ts": Int(now.timeIntervalSince1970 * 1000)]))
        return try await withCheckedThrowingContinuation { cont in
            pendingPing = cont
            Task {
                do {
                    try await ws.send(.data(frameWire(.transport, body: ct)))
                } catch {
                    self.failPing(error: error)
                }
            }
        }
    }

    private func failRpc(reqId: String, error: Error) {
        if let cont = pendingRpcs.removeValue(forKey: reqId) {
            cont.resume(throwing: error)
        }
    }

    private func failPing(error: Error) {
        if let cont = pendingPing {
            pendingPing = nil
            cont.resume(throwing: error)
        }
    }

    private func startReceiveLoop(ws: URLSessionWebSocketTask) {
        receiveLoopTask = Task {
            while !Task.isCancelled {
                do {
                    let data: Data
                    switch try await ws.receive() {
                    case .data(let d): data = d
                    case .string(let s): data = Data(s.utf8)
                    @unknown default: continue
                    }
                    try handleIncomingFrame(data)
                } catch {
                    if !Task.isCancelled {
                        await disconnect(emitOffline: true)
                    }
                    break
                }
            }
        }
    }

    private func handleIncomingFrame(_ data: Data) throws {
        guard let tag = data.first, let tx = transport else { return }
        if tag == MobileWireTag.controlError.rawValue {
            let err = try JSONDecoder().decode(WireControlError.self, from: data.dropFirst())
            if err.code == "client_revoked" {
                stateContinuation.yield(.revoked(reason: err.message))
                eventContinuation.yield(.authRevoked(reason: err.message))
            }
            return
        }
        guard tag == MobileWireTag.transport.rawValue else { return }
        let pt = try tx.decrypt(Data(data.dropFirst()))
        try dispatchDecryptedJson(pt)
    }

    private func dispatchDecryptedJson(_ jsonData: Data) throws {
        guard let obj = try JSONSerialization.jsonObject(with: jsonData) as? [String: Any],
              let type = obj["type"] as? String else { return }

        switch type {
        case "rpc_res":
            guard let reqId = obj["reqId"] as? String else { return }
            let status = obj["status"] as? Int ?? 500
            let bodyData = try JSONSerialization.data(withJSONObject: obj["body"] ?? [:])
            if let cont = pendingRpcs.removeValue(forKey: reqId) {
                cont.resume(returning: (status, bodyData))
            }
        case "rpc_res_chunk":
            guard let reqId = obj["reqId"] as? String,
                  let index = obj["index"] as? Int,
                  let total = obj["total"] as? Int,
                  let dataB64 = obj["dataB64"] as? String,
                  let partData = Data(base64Encoded: dataB64) else { return }
            var buf = chunkBuffers[reqId] ?? (total: total, parts: [:])
            buf.parts[index] = partData
            if buf.parts.count == total {
                chunkBuffers.removeValue(forKey: reqId)
                var assembled = Data()
                for i in 0..<total {
                    if let chunk = buf.parts[i] {
                        assembled.append(chunk)
                    }
                }
                try dispatchDecryptedJson(assembled)
            } else {
                chunkBuffers[reqId] = buf
            }
        case "pong":
            if let cont = pendingPing {
                pendingPing = nil
                let rtt = pingStartedAt.map { Int(Date().timeIntervalSince($0) * 1000) } ?? 0
                cont.resume(returning: rtt)
            }
        case "stream_event":
            let seq = obj["seq"] as? Int
            let nonce = obj["instanceNonce"] as? String ?? ""
            let evData = try JSONSerialization.data(withJSONObject: obj["event"] ?? [:])
            eventContinuation.yield(.event(seq: seq, instanceNonce: nonce, rawJSON: evData))
        case "stream_caught_up":
            eventContinuation.yield(.caughtUp(
                instanceNonce: obj["instanceNonce"] as? String ?? "",
                currentSeq: obj["currentSeq"] as? Int ?? 0
            ))
        case "stream_resync":
            eventContinuation.yield(.resyncRequired(
                reason: obj["reason"] as? String ?? "resync",
                instanceNonce: obj["instanceNonce"] as? String ?? "",
                currentSeq: obj["currentSeq"] as? Int ?? 0
            ))
        case "auth_revoked":
            let reason = obj["reason"] as? String ?? "revoked_by_host"
            stateContinuation.yield(.revoked(reason: reason))
            eventContinuation.yield(.authRevoked(reason: reason))
        default:
            break
        }
    }
}
