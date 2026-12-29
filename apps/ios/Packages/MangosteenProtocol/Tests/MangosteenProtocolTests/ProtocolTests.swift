import Foundation
import MangosteenCrypto
import XCTest
@testable import MangosteenProtocol

final class ProtocolTests: XCTestCase {
    func testPairingURIAndDeepLinkParsing() throws {
        let keyPair = X25519KeyPair.generate()
        let pubB64 = Base64URL.encode(keyPair.publicKey)
        let raw = "mangosteen://pair#v=1&rid=rt-ubuntu-1&rpk=\(pubB64)&inv=inv-abcdef1234567890&relay=wss%3A%2F%2Frelay.example.com%2Fv1&lan=192.168.1.5%3A4318"
        let parsed = try ParsedPairingURI.parse(raw)
        XCTAssertEqual(parsed.runtimeId, "rt-ubuntu-1")
        XCTAssertEqual(parsed.inviteId, "inv-abcdef1234567890")
        XCTAssertEqual(parsed.relayUrl, "wss://relay.example.com/v1")
        XCTAssertEqual(parsed.lanAddress, "192.168.1.5:4318")
        XCTAssertEqual(parsed.runtimePublicKey, keyPair.publicKey)

        let openUrl = URL(string: "mangosteen://open?v=1&rid=rt-ubuntu-1&pid=proj-1&tid=task-abc123&eid=ELI-1&kind=approval")!
        XCTAssertEqual(
            MobileDeepLink.parse(openUrl),
            .openTask(runtimeId: "rt-ubuntu-1", projectId: "proj-1", taskId: "task-abc123", elicitationId: "ELI-1", kind: "approval")
        )
    }

    func testCrossDeviceInboxIsolatesIdenticalProjectAndTaskIdsAcrossRuntimes() {
        let ubuntuTask = UnifiedInboxEntry(
            key: RuntimeTaskKey(runtimeId: "rt-ubuntu", projectId: "demo", taskId: "task-111111"),
            runtimeName: "Ubuntu",
            projectName: "Mangosteen",
            task: MobileTaskSummary(id: "task-111111", title: "Ubuntu Task", derivedStatus: .needsAttention, isRunning: true, waitingElicitationCount: 1, updatedAt: 100),
            derivedStatus: .needsAttention,
            isRunning: true,
            isRuntimeOnline: true
        )
        let wslTaskSameIds = UnifiedInboxEntry(
            key: RuntimeTaskKey(runtimeId: "rt-wsl", projectId: "demo", taskId: "task-111111"),
            runtimeName: "Windows WSL",
            projectName: "Mangosteen",
            task: MobileTaskSummary(id: "task-111111", title: "WSL Task", derivedStatus: .checksFailed, isRunning: false, updatedAt: 200),
            derivedStatus: .checksFailed,
            isRunning: false,
            isRuntimeOnline: false
        )

        let merged = mergeCrossDeviceInbox(entries: [wslTaskSameIds, ubuntuTask, ubuntuTask])
        // Same projectId+taskId across 2 different runtimes stay distinct, while duplicate within same runtime deduplicates
        XCTAssertEqual(merged.attention.count, 2)
        XCTAssertEqual(merged.attention[0].key.runtimeId, "rt-ubuntu")
        XCTAssertEqual(merged.attention[1].key.runtimeId, "rt-wsl")
        // Offline runtime snapshot does not inflate online badge count
        XCTAssertEqual(merged.onlineBadgeCount, 1)
    }
}
