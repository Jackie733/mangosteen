import Foundation
import MangosteenProtocol
import XCTest
@testable import MangosteenStore

final class LocalStoreTests: XCTestCase {
    func testCompositeKeyIsolationAndCacheClearPreservesDrafts() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("mgs-store-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: dir) }
        let db = try LocalDatabase(fileURL: dir.appendingPathComponent("test.sqlite"))

        let snapUbuntu = MobileSnapshotResponse(
            protocolVersion: 1,
            runtimeId: "rt-ubuntu",
            instanceNonce: "n1",
            currentSeq: 5,
            hostName: "Ubuntu",
            client: .init(id: "mob-1", name: "iPhone", policy: MobileClientPolicy()),
            generalWorkspace: nil,
            projects: [],
            inbox: MobileInboxSnapshot(attention: [], running: [], attentionCount: 0, runningCount: 0),
            harnesses: nil,
            activeRuns: nil,
            pendingElicitations: nil
        )
        let snapWsl = MobileSnapshotResponse(
            protocolVersion: 1,
            runtimeId: "rt-wsl",
            instanceNonce: "n2",
            currentSeq: 3,
            hostName: "WSL",
            client: .init(id: "mob-1", name: "iPhone", policy: MobileClientPolicy()),
            generalWorkspace: nil,
            projects: [],
            inbox: MobileInboxSnapshot(attention: [], running: [], attentionCount: 0, runningCount: 0),
            harnesses: nil,
            activeRuns: nil,
            pendingElicitations: nil
        )

        try await db.saveSnapshot(snapUbuntu)
        try await db.saveSnapshot(snapWsl)
        try await db.saveDraft(runtimeId: "rt-ubuntu", projectId: "demo", taskId: "task-1", text: "Ubuntu draft")
        try await db.saveDraft(runtimeId: "rt-wsl", projectId: "demo", taskId: "task-1", text: "WSL draft")
        try await db.savePendingOp(PendingWriteOperation(idempotencyKey: "k-1", runtimeId: "rt-ubuntu", projectId: "demo", taskId: "task-1", summary: "发送消息"))

        // Clear cache MUST wipe snapshots while keeping both drafts and pending ops intact
        try await db.clearCachePreservingDrafts()
        let snapsAfterClear = await db.loadAllSnapshots()
        XCTAssertTrue(snapsAfterClear.isEmpty)

        let draftsAfterClear = await db.loadAllDrafts()
        XCTAssertEqual(draftsAfterClear.count, 2)
        XCTAssertEqual(draftsAfterClear.first(where: { $0.runtimeId == "rt-ubuntu" })?.text, "Ubuntu draft")
        XCTAssertEqual(draftsAfterClear.first(where: { $0.runtimeId == "rt-wsl" })?.text, "WSL draft")

        let opsAfterClear = await db.loadPendingOps()
        XCTAssertEqual(opsAfterClear.count, 1)

        // Revoking rt-ubuntu wipes ONLY rt-ubuntu, leaving rt-wsl completely intact
        try await db.wipeRuntime("rt-ubuntu")
        let remainingDrafts = await db.loadAllDrafts()
        XCTAssertEqual(remainingDrafts.count, 1)
        XCTAssertEqual(remainingDrafts[0].runtimeId, "rt-wsl")
        let remainingOps = await db.loadPendingOps()
        XCTAssertTrue(remainingOps.isEmpty)
    }
}
