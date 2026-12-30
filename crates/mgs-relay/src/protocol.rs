use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::config::SERVICE_NAME;

/// Snapshot of currently connected mailboxes and client sessions.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelayStats {
    pub online_mailboxes: usize,
    pub active_client_sessions: usize,
}

/// JSON body returned by `GET /health` and `GET /v1/health`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthResponse {
    pub ok: bool,
    pub service: String,
    pub online_mailboxes: usize,
    pub active_client_sessions: usize,
}

impl HealthResponse {
    pub fn from_stats(stats: RelayStats) -> Self {
        Self {
            ok: true,
            service: SERVICE_NAME.to_string(),
            online_mailboxes: stats.online_mailboxes,
            active_client_sessions: stats.active_client_sessions,
        }
    }
}

/// Error envelope returned on `503 Service Unavailable` when a client connects to an offline mailbox.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RelayErrorEnvelope {
    pub error: RelayErrorDetail,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RelayErrorDetail {
    pub code: String,
    pub message: String,
}

impl RelayErrorEnvelope {
    pub fn runtime_offline() -> Self {
        Self {
            error: RelayErrorDetail {
                code: "runtime_offline".to_string(),
                message: "目标设备当前未连接到中继".to_string(),
            },
        }
    }
}

/// Outbound JSON control/data messages sent from the Relay to a connected Runtime.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub(crate) enum RelayToRuntimeMessage<'a> {
    Pong {
        ts: u64,
    },
    SessionOpen {
        #[serde(rename = "sessionId")]
        session_id: &'a str,
    },
    OpaqueFrame {
        #[serde(rename = "sessionId")]
        session_id: &'a str,
        #[serde(rename = "dataB64")]
        data_b64: String,
    },
    SessionClose {
        #[serde(rename = "sessionId")]
        session_id: &'a str,
        #[serde(skip_serializing_if = "Option::is_none")]
        code: Option<u16>,
        #[serde(skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
}

/// Generate a relay client session ID matching `` `rs-${randomUUID().replace(/-/g, "").slice(0, 16)}` ``.
pub(crate) fn generate_session_id() -> String {
    let hex = Uuid::new_v4().simple().to_string();
    format!("rs-{}", &hex[..16])
}

/// Return current Unix timestamp in milliseconds (matching JS `Date.now()`).
pub(crate) fn now_unix_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

/// Sanitize a WebSocket close code so it is always legal to transmit in an RFC 6455 Close frame.
/// Valid wire codes: `1000..=1003`, `1007..=1014`, `3000..=4999`. Anything else defaults to `1000`.
pub(crate) fn sanitize_close_code(code: Option<u16>) -> u16 {
    code.filter(|c| matches!(c, 1000..=1003 | 1007..=1014 | 3000..=4999))
        .unwrap_or(1000)
}

/// Truncate a WebSocket close reason to at most 123 UTF-8 bytes (RFC 6455 control frame limit).
pub(crate) fn sanitize_close_reason(reason: &str) -> String {
    const MAX_REASON_BYTES: usize = 123;
    if reason.len() <= MAX_REASON_BYTES {
        return reason.to_string();
    }
    let mut end = MAX_REASON_BYTES;
    while end > 0 && !reason.is_char_boundary(end) {
        end -= 1;
    }
    reason[..end].to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_id_format_matches_ts() {
        let sid = generate_session_id();
        assert_eq!(sid.len(), 19);
        assert!(sid.starts_with("rs-"));
        assert!(
            sid[3..]
                .bytes()
                .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        );
    }

    #[test]
    fn health_response_serializes_exact_fields() {
        let body = HealthResponse::from_stats(RelayStats {
            online_mailboxes: 2,
            active_client_sessions: 5,
        });
        let val = serde_json::to_value(&body).expect("serialize health");
        assert_eq!(
            val,
            serde_json::json!({
                "ok": true,
                "service": "mangosteen-blind-relay",
                "onlineMailboxes": 2,
                "activeClientSessions": 5
            })
        );
    }

    #[test]
    fn runtime_offline_envelope_matches_ts() {
        let env = RelayErrorEnvelope::runtime_offline();
        let val = serde_json::to_value(&env).expect("serialize offline error");
        assert_eq!(
            val,
            serde_json::json!({
                "error": {
                    "code": "runtime_offline",
                    "message": "目标设备当前未连接到中继"
                }
            })
        );
    }

    #[test]
    fn close_code_and_reason_sanitization() {
        assert_eq!(sanitize_close_code(Some(1000)), 1000);
        assert_eq!(sanitize_close_code(Some(1013)), 1013);
        assert_eq!(sanitize_close_code(Some(4000)), 4000);
        assert_eq!(sanitize_close_code(Some(4001)), 4001);
        assert_eq!(sanitize_close_code(Some(1005)), 1000);
        assert_eq!(sanitize_close_code(Some(1006)), 1000);
        assert_eq!(sanitize_close_code(Some(1015)), 1000);
        assert_eq!(sanitize_close_code(Some(999)), 1000);
        assert_eq!(sanitize_close_code(None), 1000);

        let long_cjk = "中".repeat(60); // 180 bytes
        let truncated = sanitize_close_reason(&long_cjk);
        assert!(truncated.len() <= 123);
        assert_eq!(truncated.chars().count(), 41); // 41 * 3 = 123 bytes
    }
}
