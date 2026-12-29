import Foundation
import MangosteenProtocol
@testable import MangosteenTransport
import XCTest

final class TransportTests: XCTestCase {
    func testLanOnlyStrictlyExcludesRelayRoute() {
        let record = PairedRuntimeRecord(
            runtimeId: "rt-lan-only",
            clientId: "mob-1",
            displayName: "Ubuntu Dev",
            runtimePublicKeyB64: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
            fingerprint: "11:22:33:44",
            lanAddress: "192.168.1.50:4318",
            relayUrl: "https://relay.example.com",
            relayToken: "secret-token",
            routePreference: .lanOnly
        )

        let routes = TransportRouting.candidateRoutes(record: record)
        XCTAssertEqual(routes.count, 1)
        XCTAssertEqual(routes[0].0, .lanDirect)
        XCTAssertEqual(routes[0].1.absoluteString, "ws://192.168.1.50:4318/ws/mobile")
    }

    func testAutomaticIncludesLanThenRelayAndHonorsLastWorkingRoute() {
        let record = PairedRuntimeRecord(
            runtimeId: "rt-auto",
            clientId: "mob-1",
            displayName: "WSL Box",
            runtimePublicKeyB64: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
            fingerprint: "11:22:33:44",
            lanAddress: "192.168.1.50:4318",
            relayUrl: "https://relay.example.com",
            relayToken: "tok",
            routePreference: .automatic
        )

        let defaultOrder = TransportRouting.candidateRoutes(record: record)
        XCTAssertEqual(defaultOrder.map(\.0), [.lanDirect, .blindRelay])

        let relayFirst = TransportRouting.candidateRoutes(record: record, preferredRoute: .blindRelay)
        XCTAssertEqual(relayFirst.map(\.0), [.blindRelay, .lanDirect])
        XCTAssertTrue(relayFirst[0].1.absoluteString.contains("wss://relay.example.com/client?"))
        XCTAssertTrue(relayFirst[0].1.absoluteString.contains("token=tok"))
    }

    func testChunkSplittingForLargeUploadsPreservesExactUTF8Bytes() throws {
        // 100 KB payload containing multi-byte UTF-8 Chinese characters
        let repeated = String(repeating: "山竹移动端加密传输测试🍓", count: 3500)
        let original = Data(repeated.utf8)
        XCTAssertGreaterThan(original.count, TransportChunking.maxSinglePayloadBytes)

        let chunks = try TransportChunking.splitOutgoingRequest(reqId: "ios-42", jsonData: original)
        XCTAssertGreaterThan(chunks.count, 2)

        var reassembled = Data()
        for (idx, chunkData) in chunks.enumerated() {
            let obj = try XCTUnwrap(JSONSerialization.jsonObject(with: chunkData) as? [String: Any])
            XCTAssertEqual(obj["type"] as? String, "rpc_req_chunk")
            XCTAssertEqual(obj["reqId"] as? String, "ios-42")
            XCTAssertEqual(obj["index"] as? Int, idx)
            XCTAssertEqual(obj["total"] as? Int, chunks.count)
            let b64 = try XCTUnwrap(obj["dataB64"] as? String)
            reassembled.append(try XCTUnwrap(Data(base64Encoded: b64)))
        }
        XCTAssertEqual(reassembled, original)
    }
}
