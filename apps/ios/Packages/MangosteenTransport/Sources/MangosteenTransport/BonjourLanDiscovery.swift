import Foundation
#if canImport(Network)
import Network
#endif

public struct DiscoveredLanRuntime: Sendable, Equatable, Identifiable {
    public var id: String { name }
    public let name: String
    public let runtimeId: String?
    public let lanAddress: String

    public init(name: String, runtimeId: String?, lanAddress: String) {
        self.name = name
        self.runtimeId = runtimeId
        self.lanAddress = lanAddress
    }
}

public enum NetworkInterfaceSummary: String, Sendable, Equatable {
    case wifi = "Wi-Fi"
    case cellular = "蜂窝网络"
    case wired = "有线网络"
    case unavailable = "无网络"
    case other = "在线"
}

/// Discovers local `_mangosteen._tcp` hubs via Bonjour (`NWBrowser`) and monitors Wi-Fi ↔ 5G
/// network path changes (`NWPathMonitor`) so `AppModel` can seamlessly re-establish Noise tunnels.
public final class NetworkLanMonitor: @unchecked Sendable {
    #if canImport(Network)
    private let queue = DispatchQueue(label: "dev.mangosteen.network.monitor")
    private var browser: NWBrowser?
    private var pathMonitor: NWPathMonitor?
    #endif

    public let pathStream: AsyncStream<NetworkInterfaceSummary>
    private let pathContinuation: AsyncStream<NetworkInterfaceSummary>.Continuation

    public let bonjourStream: AsyncStream<[DiscoveredLanRuntime]>
    private let bonjourContinuation: AsyncStream<[DiscoveredLanRuntime]>.Continuation

    public init() {
        (self.pathStream, self.pathContinuation) = AsyncStream.makeStream(of: NetworkInterfaceSummary.self)
        (self.bonjourStream, self.bonjourContinuation) = AsyncStream.makeStream(of: [DiscoveredLanRuntime].self)
    }

    public func start() {
        #if canImport(Network)
        let monitor = NWPathMonitor()
        monitor.pathUpdateHandler = { [weak self] path in
            guard let self else { return }
            let summary: NetworkInterfaceSummary
            if path.status != .satisfied {
                summary = .unavailable
            } else if path.usesInterfaceType(.wifi) {
                summary = .wifi
            } else if path.usesInterfaceType(.cellular) {
                summary = .cellular
            } else if path.usesInterfaceType(.wiredEthernet) {
                summary = .wired
            } else {
                summary = .other
            }
            self.pathContinuation.yield(summary)
        }
        monitor.start(queue: queue)
        self.pathMonitor = monitor

        let params = NWParameters()
        params.includePeerToPeer = false
        let browser = NWBrowser(for: .bonjourWithTXTRecord(type: "_mangosteen._tcp", domain: nil), using: params)
        browser.browseResultsChangedHandler = { [weak self] results, _ in
            guard let self else { return }
            var found: [DiscoveredLanRuntime] = []
            for result in results {
                guard case .service(let name, _, _, _) = result.endpoint else { continue }
                var rid: String?
                var port = "4318"
                if case .bonjour(let txt) = result.metadata {
                    rid = txt["rid"]
                    if let p = txt["port"], !p.isEmpty { port = p }
                }
                let host = name.hasSuffix(".local") ? name : "\(name).local"
                found.append(DiscoveredLanRuntime(
                    name: name,
                    runtimeId: rid,
                    lanAddress: "ws://\(host):\(port)/ws/mobile"
                ))
            }
            self.bonjourContinuation.yield(found)
        }
        browser.start(queue: queue)
        self.browser = browser
        #endif
    }

    public func stop() {
        #if canImport(Network)
        browser?.cancel()
        browser = nil
        pathMonitor?.cancel()
        pathMonitor = nil
        #endif
    }

    deinit {
        stop()
    }
}
