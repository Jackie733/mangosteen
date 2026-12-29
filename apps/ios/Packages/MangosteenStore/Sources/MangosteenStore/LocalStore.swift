import Foundation
import MangosteenProtocol
import SQLite3

public enum PendingWriteState: String, Codable, Sendable {
    case sending
    case unknown
    case confirmed
}

public struct PendingWriteOperation: Codable, Sendable, Identifiable, Equatable {
    public var id: String { idempotencyKey }
    public let idempotencyKey: String
    public let runtimeId: String
    public let projectId: String
    public let taskId: String?
    public let summary: String
    public var state: PendingWriteState
    public let createdAt: Double

    public init(
        idempotencyKey: String,
        runtimeId: String,
        projectId: String,
        taskId: String?,
        summary: String,
        state: PendingWriteState = .sending,
        createdAt: Double = Date().timeIntervalSince1970 * 1000
    ) {
        self.idempotencyKey = idempotencyKey
        self.runtimeId = runtimeId
        self.projectId = projectId
        self.taskId = taskId
        self.summary = summary
        self.state = state
        self.createdAt = createdAt
    }
}

public struct LocalDraftRecord: Codable, Sendable, Identifiable, Equatable {
    public var id: String { scopeKey }
    public let scopeKey: String
    public let runtimeId: String
    public let projectId: String
    public let taskId: String
    public let text: String
    public let updatedAt: Double

    public init(runtimeId: String, projectId: String, taskId: String, text: String, updatedAt: Double = Date().timeIntervalSince1970 * 1000) {
        self.scopeKey = "\(runtimeId)::\(projectId)::\(taskId)"
        self.runtimeId = runtimeId
        self.projectId = projectId
        self.taskId = taskId
        self.text = text
        self.updatedAt = updatedAt
    }
}

private let SQLITE_TRANSIENT = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

/// Zero-dependency native SQLite WAL local-first store living inside the app's protected sandbox.
///
/// Key invariants:
/// - Strict `(runtime_id, project_id, task_id)` composite keys prevent cross-runtime data collision.
/// - Physical table separation: `clearCache()` wipes ONLY `cached_snapshots` & `cached_task_details`
///   and NEVER deletes `local_drafts` or `pending_ops`.
/// - `deleteRuntime(runtimeId:)` wipes all cached data, drafts, and pending ops for a revoked device
///   without touching any other paired runtime.
public actor LocalDatabase {
    nonisolated(unsafe) private var db: OpaquePointer?

    public init(fileURL: URL) throws {
        let dir = fileURL.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        #if os(iOS)
        try? FileManager.default.setAttributes(
            [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
            ofItemAtPath: dir.path
        )
        #endif

        var handle: OpaquePointer?
        let flags = SQLITE_OPEN_CREATE | SQLITE_OPEN_READWRITE | SQLITE_OPEN_FULLMUTEX
        guard sqlite3_open_v2(fileURL.path, &handle, flags, nil) == SQLITE_OK, let handle else {
            let err = handle.flatMap { String(cString: sqlite3_errmsg($0)) } ?? "sqlite3_open_v2 failed"
            if let handle { sqlite3_close(handle) }
            throw NSError(domain: "MangosteenStore", code: 1, userInfo: [NSLocalizedDescriptionKey: err])
        }
        self.db = handle
        #if os(iOS)
        try? FileManager.default.setAttributes(
            [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
            ofItemAtPath: fileURL.path
        )
        #endif
        try Self.exec(handle, """
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        CREATE TABLE IF NOT EXISTS cached_snapshots (
            runtime_id TEXT PRIMARY KEY,
            payload BLOB NOT NULL,
            updated_at REAL NOT NULL
        );
        CREATE TABLE IF NOT EXISTS cached_task_details (
            runtime_id TEXT NOT NULL,
            project_id TEXT NOT NULL,
            task_id TEXT NOT NULL,
            payload BLOB NOT NULL,
            updated_at REAL NOT NULL,
            PRIMARY KEY (runtime_id, project_id, task_id)
        );
        CREATE TABLE IF NOT EXISTS local_drafts (
            runtime_id TEXT NOT NULL,
            project_id TEXT NOT NULL,
            task_id TEXT NOT NULL,
            text TEXT NOT NULL,
            updated_at REAL NOT NULL,
            PRIMARY KEY (runtime_id, project_id, task_id)
        );
        CREATE TABLE IF NOT EXISTS pending_ops (
            idempotency_key TEXT PRIMARY KEY,
            runtime_id TEXT NOT NULL,
            payload BLOB NOT NULL,
            created_at REAL NOT NULL
        );
        """)
    }

    deinit {
        if let db {
            sqlite3_close(db)
        }
    }

    private static func exec(_ db: OpaquePointer, _ sql: String) throws {
        var errMsg: UnsafeMutablePointer<CChar>?
        if sqlite3_exec(db, sql, nil, nil, &errMsg) != SQLITE_OK {
            let msg = errMsg.map { String(cString: $0) } ?? "SQLite error"
            sqlite3_free(errMsg)
            throw NSError(domain: "MangosteenStore", code: 2, userInfo: [NSLocalizedDescriptionKey: msg])
        }
    }

    // MARK: - Snapshots Cache

    public func saveSnapshot(_ snapshot: MobileSnapshotResponse) throws {
        guard let db else { return }
        let data = try JSONEncoder().encode(snapshot)
        var stmt: OpaquePointer?
        let sql = "INSERT OR REPLACE INTO cached_snapshots (runtime_id, payload, updated_at) VALUES (?, ?, ?);"
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else { return }
        defer { sqlite3_finalize(stmt) }
        sqlite3_bind_text(stmt, 1, snapshot.runtimeId, -1, SQLITE_TRANSIENT)
        data.withUnsafeBytes { raw in
            _ = sqlite3_bind_blob(stmt, 2, raw.baseAddress, Int32(data.count), SQLITE_TRANSIENT)
        }
        sqlite3_bind_double(stmt, 3, Date().timeIntervalSince1970 * 1000)
        sqlite3_step(stmt)
    }

    public func loadAllSnapshots() -> [String: MobileSnapshotResponse] {
        guard let db else { return [:] }
        var result: [String: MobileSnapshotResponse] = [:]
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, "SELECT runtime_id, payload FROM cached_snapshots;", -1, &stmt, nil) == SQLITE_OK,
              let stmt else { return [:] }
        defer { sqlite3_finalize(stmt) }
        while sqlite3_step(stmt) == SQLITE_ROW {
            guard let ridPtr = sqlite3_column_text(stmt, 0),
                  let blobPtr = sqlite3_column_blob(stmt, 1) else { continue }
            let rid = String(cString: ridPtr)
            let count = Int(sqlite3_column_bytes(stmt, 1))
            let data = Data(bytes: blobPtr, count: count)
            if let snap = try? JSONDecoder().decode(MobileSnapshotResponse.self, from: data) {
                result[rid] = snap
            }
        }
        return result
    }

    // MARK: - Task Detail Cache (Opt-in conversation cache)

    public func saveTaskDetail(key: RuntimeTaskKey, response: TaskDetailResponse) throws {
        guard let db else { return }
        let data = try JSONEncoder().encode(response)
        var stmt: OpaquePointer?
        let sql = "INSERT OR REPLACE INTO cached_task_details (runtime_id, project_id, task_id, payload, updated_at) VALUES (?, ?, ?, ?, ?);"
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else { return }
        defer { sqlite3_finalize(stmt) }
        sqlite3_bind_text(stmt, 1, key.runtimeId, -1, SQLITE_TRANSIENT)
        sqlite3_bind_text(stmt, 2, key.projectId, -1, SQLITE_TRANSIENT)
        sqlite3_bind_text(stmt, 3, key.taskId, -1, SQLITE_TRANSIENT)
        data.withUnsafeBytes { raw in
            _ = sqlite3_bind_blob(stmt, 4, raw.baseAddress, Int32(data.count), SQLITE_TRANSIENT)
        }
        sqlite3_bind_double(stmt, 5, Date().timeIntervalSince1970 * 1000)
        sqlite3_step(stmt)
    }

    public func loadTaskDetail(key: RuntimeTaskKey) -> TaskDetailResponse? {
        guard let db else { return nil }
        var stmt: OpaquePointer?
        let sql = "SELECT payload FROM cached_task_details WHERE runtime_id = ? AND project_id = ? AND task_id = ?;"
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else { return nil }
        defer { sqlite3_finalize(stmt) }
        sqlite3_bind_text(stmt, 1, key.runtimeId, -1, SQLITE_TRANSIENT)
        sqlite3_bind_text(stmt, 2, key.projectId, -1, SQLITE_TRANSIENT)
        sqlite3_bind_text(stmt, 3, key.taskId, -1, SQLITE_TRANSIENT)
        guard sqlite3_step(stmt) == SQLITE_ROW, let blobPtr = sqlite3_column_blob(stmt, 0) else { return nil }
        let count = Int(sqlite3_column_bytes(stmt, 0))
        return try? JSONDecoder().decode(TaskDetailResponse.self, from: Data(bytes: blobPtr, count: count))
    }

    // MARK: - Local Drafts (Survive cache clear; never auto-sent on reconnect)

    public func saveDraft(runtimeId: String, projectId: String, taskId: String, text: String) throws {
        guard let db else { return }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            try deleteDraft(runtimeId: runtimeId, projectId: projectId, taskId: taskId)
            return
        }
        var stmt: OpaquePointer?
        let sql = "INSERT OR REPLACE INTO local_drafts (runtime_id, project_id, task_id, text, updated_at) VALUES (?, ?, ?, ?, ?);"
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else { return }
        defer { sqlite3_finalize(stmt) }
        sqlite3_bind_text(stmt, 1, runtimeId, -1, SQLITE_TRANSIENT)
        sqlite3_bind_text(stmt, 2, projectId, -1, SQLITE_TRANSIENT)
        sqlite3_bind_text(stmt, 3, taskId, -1, SQLITE_TRANSIENT)
        sqlite3_bind_text(stmt, 4, text, -1, SQLITE_TRANSIENT)
        sqlite3_bind_double(stmt, 5, Date().timeIntervalSince1970 * 1000)
        sqlite3_step(stmt)
    }

    public func deleteDraft(runtimeId: String, projectId: String, taskId: String) throws {
        guard let db else { return }
        var stmt: OpaquePointer?
        let sql = "DELETE FROM local_drafts WHERE runtime_id = ? AND project_id = ? AND task_id = ?;"
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else { return }
        defer { sqlite3_finalize(stmt) }
        sqlite3_bind_text(stmt, 1, runtimeId, -1, SQLITE_TRANSIENT)
        sqlite3_bind_text(stmt, 2, projectId, -1, SQLITE_TRANSIENT)
        sqlite3_bind_text(stmt, 3, taskId, -1, SQLITE_TRANSIENT)
        sqlite3_step(stmt)
    }

    public func loadAllDrafts() -> [LocalDraftRecord] {
        guard let db else { return [] }
        var list: [LocalDraftRecord] = []
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, "SELECT runtime_id, project_id, task_id, text, updated_at FROM local_drafts ORDER BY updated_at DESC;", -1, &stmt, nil) == SQLITE_OK,
              let stmt else { return [] }
        defer { sqlite3_finalize(stmt) }
        while sqlite3_step(stmt) == SQLITE_ROW {
            guard let rPtr = sqlite3_column_text(stmt, 0),
                  let pPtr = sqlite3_column_text(stmt, 1),
                  let tPtr = sqlite3_column_text(stmt, 2),
                  let txtPtr = sqlite3_column_text(stmt, 3) else { continue }
            list.append(LocalDraftRecord(
                runtimeId: String(cString: rPtr),
                projectId: String(cString: pPtr),
                taskId: String(cString: tPtr),
                text: String(cString: txtPtr),
                updatedAt: sqlite3_column_double(stmt, 4)
            ))
        }
        return list
    }

    // MARK: - Pending Idempotent Write Operations

    public func savePendingOp(_ op: PendingWriteOperation) throws {
        guard let db else { return }
        let data = try JSONEncoder().encode(op)
        var stmt: OpaquePointer?
        let sql = "INSERT OR REPLACE INTO pending_ops (idempotency_key, runtime_id, payload, created_at) VALUES (?, ?, ?, ?);"
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else { return }
        defer { sqlite3_finalize(stmt) }
        sqlite3_bind_text(stmt, 1, op.idempotencyKey, -1, SQLITE_TRANSIENT)
        sqlite3_bind_text(stmt, 2, op.runtimeId, -1, SQLITE_TRANSIENT)
        data.withUnsafeBytes { raw in
            _ = sqlite3_bind_blob(stmt, 3, raw.baseAddress, Int32(data.count), SQLITE_TRANSIENT)
        }
        sqlite3_bind_double(stmt, 4, op.createdAt)
        sqlite3_step(stmt)
    }

    public func removePendingOp(idempotencyKey: String) throws {
        guard let db else { return }
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, "DELETE FROM pending_ops WHERE idempotency_key = ?;", -1, &stmt, nil) == SQLITE_OK,
              let stmt else { return }
        defer { sqlite3_finalize(stmt) }
        sqlite3_bind_text(stmt, 1, idempotencyKey, -1, SQLITE_TRANSIENT)
        sqlite3_step(stmt)
    }

    public func loadPendingOps(runtimeId: String? = nil) -> [PendingWriteOperation] {
        guard let db else { return [] }
        var list: [PendingWriteOperation] = []
        var stmt: OpaquePointer?
        let sql = runtimeId == nil
            ? "SELECT payload FROM pending_ops ORDER BY created_at DESC;"
            : "SELECT payload FROM pending_ops WHERE runtime_id = ? ORDER BY created_at DESC;"
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else { return [] }
        defer { sqlite3_finalize(stmt) }
        if let runtimeId {
            sqlite3_bind_text(stmt, 1, runtimeId, -1, SQLITE_TRANSIENT)
        }
        while sqlite3_step(stmt) == SQLITE_ROW {
            guard let blobPtr = sqlite3_column_blob(stmt, 0) else { continue }
            let count = Int(sqlite3_column_bytes(stmt, 0))
            if let op = try? JSONDecoder().decode(PendingWriteOperation.self, from: Data(bytes: blobPtr, count: count)) {
                list.append(op)
            }
        }
        return list
    }

    // MARK: - Maintenance & Revocation Wipe

    /// Clears ONLY cached server snapshots & task details; strictly preserves local drafts and pending ops.
    public func clearCachePreservingDrafts() throws {
        guard let db else { return }
        try Self.exec(db, "DELETE FROM cached_snapshots; DELETE FROM cached_task_details;")
    }

    /// Completely wipes all cached data and pending operations for a single revoked/removed runtime.
    public func wipeRuntime(_ runtimeId: String) throws {
        guard let db else { return }
        for table in ["cached_snapshots", "cached_task_details", "local_drafts", "pending_ops"] {
            var stmt: OpaquePointer?
            guard sqlite3_prepare_v2(db, "DELETE FROM \(table) WHERE runtime_id = ?;", -1, &stmt, nil) == SQLITE_OK,
                  let stmt else { continue }
            defer { sqlite3_finalize(stmt) }
            sqlite3_bind_text(stmt, 1, runtimeId, -1, SQLITE_TRANSIENT)
            sqlite3_step(stmt)
        }
    }
}
