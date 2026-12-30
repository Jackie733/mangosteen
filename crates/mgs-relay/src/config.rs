use std::time::Duration;
use thiserror::Error;

/// Default bind host matching `services/relay/src/index.ts` and `deploy/ecs/Dockerfile.relay`.
pub const DEFAULT_HOST: &str = "0.0.0.0";
/// Default TCP port matching `services/relay/src/index.ts` and `deploy/ecs/Dockerfile.relay`.
pub const DEFAULT_PORT: u16 = 8787;
/// Maximum WebSocket payload/frame length (128 KiB), matching `MAX_FRAME_BYTES`.
pub const MAX_FRAME_BYTES: usize = 128 * 1024;
/// Maximum concurrent client sessions allowed per mailbox, matching `MAX_SESSIONS_PER_MAILBOX`.
pub const MAX_SESSIONS_PER_MAILBOX: usize = 16;
/// Default connection idle timeout (120 seconds), matching `Bun.serve({ idleTimeout: 120 })`.
pub const DEFAULT_IDLE_TIMEOUT: Duration = Duration::from_secs(120);
/// Service identifier returned by `/health` and `/v1/health`.
pub const SERVICE_NAME: &str = "mangosteen-blind-relay";

/// Errors produced when loading or validating [`RelayConfig`].
#[derive(Debug, Error)]
pub enum RelayConfigError {
    #[error("invalid RELAY_PORT value {value:?}: {source}")]
    InvalidPort {
        value: String,
        #[source]
        source: std::num::ParseIntError,
    },
}

/// Configuration for the Mangosteen Blind E2EE WebSocket Relay.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RelayConfig {
    /// Interface/host to bind (`RELAY_HOST`, default `"0.0.0.0"`).
    pub host: String,
    /// TCP port to bind (`RELAY_PORT`, default `8787`; `0` lets the OS pick an ephemeral port).
    pub port: u16,
    /// Optional shared secret restricting relay access (`RELAY_TOKEN`).
    pub relay_token: Option<String>,
    /// Maximum WebSocket message and frame payload size in bytes (default 128 KiB).
    pub max_frame_bytes: usize,
    /// Maximum concurrent client sessions allowed per mailbox (default 16).
    pub max_sessions_per_mailbox: usize,
    /// Idle connection timeout before closing inactive WebSockets (default 120s).
    pub idle_timeout: Duration,
}

impl Default for RelayConfig {
    fn default() -> Self {
        Self {
            host: DEFAULT_HOST.to_string(),
            port: DEFAULT_PORT,
            relay_token: None,
            max_frame_bytes: MAX_FRAME_BYTES,
            max_sessions_per_mailbox: MAX_SESSIONS_PER_MAILBOX,
            idle_timeout: DEFAULT_IDLE_TIMEOUT,
        }
    }
}

impl RelayConfig {
    /// Load relay configuration from process environment variables:
    /// - `RELAY_HOST` (default `"0.0.0.0"`)
    /// - `RELAY_PORT` (default `8787`)
    /// - `RELAY_TOKEN` (optional; trimmed, empty treated as `None`)
    pub fn from_env() -> Result<Self, RelayConfigError> {
        Self::from_env_lookup(|key| std::env::var(key).ok())
    }

    /// Load relay configuration using a custom environment lookup function (useful for testing).
    pub fn from_env_lookup<F>(lookup: F) -> Result<Self, RelayConfigError>
    where
        F: Fn(&str) -> Option<String>,
    {
        let host = lookup("RELAY_HOST")
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| DEFAULT_HOST.to_string());

        let port = match lookup("RELAY_PORT") {
            Some(raw) if !raw.trim().is_empty() => {
                let trimmed = raw.trim();
                trimmed
                    .parse::<u16>()
                    .map_err(|source| RelayConfigError::InvalidPort { value: raw, source })?
            }
            _ => DEFAULT_PORT,
        };

        let relay_token = lookup("RELAY_TOKEN").and_then(normalize_token);

        Ok(Self {
            host,
            port,
            relay_token,
            ..Self::default()
        })
    }

    /// Set the bind host.
    pub fn with_host(mut self, host: impl Into<String>) -> Self {
        self.host = host.into();
        self
    }

    /// Set the bind port.
    pub fn with_port(mut self, port: u16) -> Self {
        self.port = port;
        self
    }

    /// Set the optional relay token (trimmed; empty string becomes `None`).
    pub fn with_token(mut self, token: Option<impl Into<String>>) -> Self {
        self.relay_token = token.and_then(|t| normalize_token(t.into()));
        self
    }

    /// Set the maximum WebSocket payload size in bytes.
    pub fn with_max_frame_bytes(mut self, max_frame_bytes: usize) -> Self {
        self.max_frame_bytes = max_frame_bytes;
        self
    }

    /// Set the maximum concurrent client sessions allowed per mailbox.
    pub fn with_max_sessions_per_mailbox(mut self, max_sessions: usize) -> Self {
        self.max_sessions_per_mailbox = max_sessions;
        self
    }

    /// Set the WebSocket idle timeout.
    pub fn with_idle_timeout(mut self, idle_timeout: Duration) -> Self {
        self.idle_timeout = idle_timeout;
        self
    }

    /// Return the normalized token (trimmed, non-empty) if configured.
    pub fn expected_token(&self) -> Option<&str> {
        self.relay_token
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
    }

    /// Format the `host:port` bind target for `TcpListener::bind`.
    pub fn bind_addr(&self) -> String {
        if self.host.contains(':') && !self.host.starts_with('[') {
            format!("[{}]:{}", self.host, self.port)
        } else {
            format!("{}:{}", self.host, self.port)
        }
    }

    /// Host shown in startup logs (mirrors TS: `0.0.0.0` -> `127.0.0.1`).
    pub fn display_host(&self) -> &str {
        if self.host == "0.0.0.0" {
            "127.0.0.1"
        } else {
            &self.host
        }
    }
}

pub(crate) fn normalize_token(raw: String) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

/// Normalize and validate a mailbox ID against `/^[a-f0-9]{16,64}$/`.
pub fn normalize_mailbox_id(raw: &str) -> Option<String> {
    let normalized = raw.trim().to_ascii_lowercase();
    if is_valid_mailbox_id(&normalized) {
        Some(normalized)
    } else {
        None
    }
}

/// Check whether an already-lowercased string matches `/^[a-f0-9]{16,64}$/`.
pub fn is_valid_mailbox_id(mailbox_id: &str) -> bool {
    let len = mailbox_id.len();
    (16..=64).contains(&len)
        && mailbox_id
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Constant-time byte slice equality check for token verification.
pub(crate) fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    #[test]
    fn env_defaults_match_ts() {
        let cfg = RelayConfig::from_env_lookup(|_| None).expect("default config");
        assert_eq!(cfg.host, "0.0.0.0");
        assert_eq!(cfg.port, 8787);
        assert_eq!(cfg.relay_token, None);
        assert_eq!(cfg.max_frame_bytes, 128 * 1024);
        assert_eq!(cfg.max_sessions_per_mailbox, 16);
        assert_eq!(cfg.idle_timeout, Duration::from_secs(120));
        assert_eq!(cfg.display_host(), "127.0.0.1");
    }

    #[test]
    fn env_overrides_and_trimming() {
        let vars = HashMap::from([
            ("RELAY_HOST", " 127.0.0.1 "),
            ("RELAY_PORT", "9999"),
            ("RELAY_TOKEN", "  secret-token  "),
        ]);
        let cfg = RelayConfig::from_env_lookup(|k| vars.get(k).map(|s| (*s).to_string()))
            .expect("custom config");
        assert_eq!(cfg.host, "127.0.0.1");
        assert_eq!(cfg.port, 9999);
        assert_eq!(cfg.relay_token.as_deref(), Some("secret-token"));
        assert_eq!(cfg.display_host(), "127.0.0.1");
    }

    #[test]
    fn env_blank_token_is_none() {
        let vars = HashMap::from([("RELAY_TOKEN", "   ")]);
        let cfg = RelayConfig::from_env_lookup(|k| vars.get(k).map(|s| (*s).to_string()))
            .expect("blank token config");
        assert_eq!(cfg.relay_token, None);
        assert_eq!(cfg.expected_token(), None);
    }

    #[test]
    fn env_invalid_port_errors() {
        let vars = HashMap::from([("RELAY_PORT", "not-a-port")]);
        let err = RelayConfig::from_env_lookup(|k| vars.get(k).map(|s| (*s).to_string()))
            .expect_err("invalid port should fail");
        assert!(err.to_string().contains("RELAY_PORT"));
    }

    #[test]
    fn mailbox_validation_matches_regex() {
        assert_eq!(
            normalize_mailbox_id("  0123456789ABCDEF  ").as_deref(),
            Some("0123456789abcdef")
        );
        assert!(normalize_mailbox_id(&"a".repeat(16)).is_some());
        assert!(normalize_mailbox_id(&"f".repeat(64)).is_some());
        assert!(normalize_mailbox_id(&"a".repeat(15)).is_none());
        assert!(normalize_mailbox_id(&"a".repeat(65)).is_none());
        assert!(normalize_mailbox_id("0123456789abcdeg").is_none());
        assert!(normalize_mailbox_id("").is_none());
    }
}
