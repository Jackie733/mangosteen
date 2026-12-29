export type MangosteenErrorCode =
  | "not_initialized"
  | "already_initialized"
  | "invalid_path"
  | "symlink_not_allowed"
  | "invalid_input"
  | "forbidden"
  | "payload_too_large"
  | "not_found"
  | "revision_conflict"
  | "conflict"
  | "already_running"
  | "runtime_already_running"
  | "invalid_transition"
  | "approval_required"
  | "acceptance_gate_failed"
  | "corrupt_record"
  | "capability_unsupported"
  | "unsupported_schema"
  | "schema_mismatch"
  | "lock_timeout"
  | "node_offline"
  | "node_unreachable"
  | "protocol_mismatch"
  | "execution_failed";

/** Domain and storage error with a stable machine-readable error code. */
export class MangosteenError extends Error {
  readonly code: MangosteenErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: MangosteenErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "MangosteenError";
    this.code = code;
    this.details = details;
  }

  toJSON(): { code: MangosteenErrorCode; message: string; details?: Record<string, unknown> } {
    return this.details ? { code: this.code, message: this.message, details: this.details } : { code: this.code, message: this.message };
  }
}
