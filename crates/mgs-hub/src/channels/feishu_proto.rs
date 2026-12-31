//! Native Rust implementation of Feishu's official `pbbp2` WebSocket Protobuf protocol
//! (`pbbp2.Frame`, `pbbp2.Header`, endpoint negotiation payloads, fragment merger, and ACK frames).
//!
//! Wire-compatible with `@larksuiteoapi/node-sdk` and Feishu Open Platform Long Connection.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use prost::Message;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

/// Control frame method (`pbbp2.Frame.method = 0`): ping / pong.
pub const FRAME_METHOD_CONTROL: i32 = 0;
/// Data frame method (`pbbp2.Frame.method = 1`): event / card callback.
pub const FRAME_METHOD_DATA: i32 = 1;

pub const HEADER_TYPE: &str = "type";
pub const HEADER_MESSAGE_ID: &str = "message_id";
pub const HEADER_SUM: &str = "sum";
pub const HEADER_SEQ: &str = "seq";
pub const HEADER_TRACE_ID: &str = "trace_id";
pub const HEADER_BIZ_RT: &str = "biz_rt";

pub const MSG_TYPE_EVENT: &str = "event";
pub const MSG_TYPE_CARD: &str = "card";
pub const MSG_TYPE_PING: &str = "ping";
pub const MSG_TYPE_PONG: &str = "pong";

pub const WS_ERR_OK: i64 = 0;
pub const WS_ERR_SYSTEM_BUSY: i64 = 1;
pub const WS_ERR_FORBIDDEN: i64 = 403;
pub const WS_ERR_AUTH_FAILED: i64 = 514;
pub const WS_ERR_INTERNAL_ERROR: i64 = 1_000_040_343;
pub const WS_ERR_EXCEED_CONN_LIMIT: i64 = 1_000_040_350;

pub const FRAGMENT_TTL: Duration = Duration::from_secs(10);

/// `pbbp2.Header` Protobuf message.
#[derive(Clone, PartialEq, Eq, prost::Message)]
pub struct PbHeader {
    #[prost(string, tag = "1")]
    pub key: String,
    #[prost(string, tag = "2")]
    pub value: String,
}

impl PbHeader {
    pub fn new(key: impl Into<String>, value: impl Into<String>) -> Self {
        Self {
            key: key.into(),
            value: value.into(),
        }
    }
}

/// `pbbp2.Frame` Protobuf message matching Feishu's official `pbbp2.proto` schema.
#[derive(Clone, PartialEq, Eq, prost::Message)]
pub struct PbFrame {
    #[prost(uint64, tag = "1")]
    pub seq_id: u64,
    #[prost(uint64, tag = "2")]
    pub log_id: u64,
    #[prost(int32, tag = "3")]
    pub service: i32,
    #[prost(int32, tag = "4")]
    pub method: i32,
    #[prost(message, repeated, tag = "5")]
    pub headers: Vec<PbHeader>,
    #[prost(string, optional, tag = "6")]
    pub payload_encoding: Option<String>,
    #[prost(string, optional, tag = "7")]
    pub payload_type: Option<String>,
    #[prost(bytes = "vec", optional, tag = "8")]
    pub payload: Option<Vec<u8>>,
    #[prost(string, optional, tag = "9")]
    pub log_id_new: Option<String>,
}

impl PbFrame {
    pub fn encode_bytes(&self) -> Vec<u8> {
        let mut buf = Vec::with_capacity(self.encoded_len());
        self.encode(&mut buf)
            .expect("in-memory protobuf encode never fails");
        buf
    }

    pub fn decode_bytes(bytes: &[u8]) -> Result<Self, prost::DecodeError> {
        Self::decode(bytes)
    }

    pub fn header(&self, key: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|h| h.key == key)
            .map(|h| h.value.as_str())
    }

    pub fn header_map(&self) -> HashMap<&str, &str> {
        let mut map = HashMap::with_capacity(self.headers.len());
        for h in &self.headers {
            map.insert(h.key.as_str(), h.value.as_str());
        }
        map
    }

    /// Constructs a Feishu control `ping` frame (`method = 0`, `type = "ping"`).
    pub fn build_ping(service_id: i32) -> Self {
        Self {
            seq_id: 0,
            log_id: 0,
            service: service_id,
            method: FRAME_METHOD_CONTROL,
            headers: vec![PbHeader::new(HEADER_TYPE, MSG_TYPE_PING)],
            payload_encoding: None,
            payload_type: None,
            payload: None,
            log_id_new: None,
        }
    }

    /// Constructs a Feishu control `pong` frame (primarily useful for mock server tests).
    pub fn build_pong(service_id: i32, config: &WsClientConfig) -> Self {
        let payload = serde_json::to_vec(config).unwrap_or_default();
        Self {
            seq_id: 0,
            log_id: 0,
            service: service_id,
            method: FRAME_METHOD_CONTROL,
            headers: vec![PbHeader::new(HEADER_TYPE, MSG_TYPE_PONG)],
            payload_encoding: None,
            payload_type: None,
            payload: Some(payload),
            log_id_new: None,
        }
    }

    /// Constructs an immediate ACK response frame for an inbound data (`event` / `card`) frame,
    /// preserving original routing headers (`type`, `message_id`, `sum`, `seq`, `trace_id`)
    /// and appending `biz_rt`.
    pub fn build_ack(&self, code: u16, response_data: Option<&Value>, biz_rt_ms: i64) -> Self {
        let mut headers = self.headers.clone();
        headers.push(PbHeader::new(HEADER_BIZ_RT, biz_rt_ms.to_string()));
        let ack_json = match response_data {
            Some(val) => {
                let encoded = BASE64_STANDARD.encode(serde_json::to_vec(val).unwrap_or_default());
                json!({
                    "code": code,
                    "data": encoded,
                })
            }
            None => json!({ "code": code }),
        };
        Self {
            seq_id: self.seq_id,
            log_id: self.log_id,
            service: self.service,
            method: self.method,
            headers,
            payload_encoding: self.payload_encoding.clone(),
            payload_type: self.payload_type.clone(),
            payload: Some(serde_json::to_vec(&ack_json).unwrap_or_default()),
            log_id_new: self.log_id_new.clone(),
        }
    }
}

/// Request body sent to `POST /callback/ws/endpoint`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WsEndpointRequest {
    #[serde(rename = "AppID")]
    pub app_id: String,
    #[serde(rename = "AppSecret")]
    pub app_secret: String,
}

/// `ClientConfig` returned by `/callback/ws/endpoint` and in `pong` control frames.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WsClientConfig {
    #[serde(rename = "ReconnectCount", default = "default_reconnect_count")]
    pub reconnect_count: i32,
    #[serde(rename = "ReconnectInterval", default = "default_reconnect_interval")]
    pub reconnect_interval: u64,
    #[serde(rename = "ReconnectNonce", default = "default_reconnect_nonce")]
    pub reconnect_nonce: u64,
    #[serde(rename = "PingInterval", default = "default_ping_interval")]
    pub ping_interval: u64,
}

const fn default_reconnect_count() -> i32 {
    -1
}

const fn default_reconnect_interval() -> u64 {
    120
}

const fn default_reconnect_nonce() -> u64 {
    30
}

const fn default_ping_interval() -> u64 {
    120
}

impl Default for WsClientConfig {
    fn default() -> Self {
        Self {
            reconnect_count: default_reconnect_count(),
            reconnect_interval: default_reconnect_interval(),
            reconnect_nonce: default_reconnect_nonce(),
            ping_interval: default_ping_interval(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WsEndpointData {
    #[serde(rename = "URL")]
    pub url: String,
    #[serde(rename = "ClientConfig", default)]
    pub client_config: WsClientConfig,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WsEndpointResponse {
    pub code: i64,
    #[serde(default)]
    pub msg: String,
    #[serde(default)]
    pub data: Option<WsEndpointData>,
}

/// Decoded ACK payload inside a `pbbp2.Frame` response.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WsAckPayload {
    pub code: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<String>,
}

impl WsAckPayload {
    pub fn decode_data_json(&self) -> Option<Value> {
        let b64 = self.data.as_deref()?;
        let bytes = BASE64_STANDARD.decode(b64).ok()?;
        serde_json::from_slice(&bytes).ok()
    }
}

struct FragmentBucket {
    parts: Vec<Option<Vec<u8>>>,
    created_at: Instant,
}

/// Reassembles fragmented `pbbp2` data frames (`sum` / `seq` / `message_id`)
/// with malformed-metadata validation and TTL cleanup.
#[derive(Default)]
pub struct FragmentCache {
    buckets: HashMap<String, FragmentBucket>,
}

impl FragmentCache {
    pub fn new() -> Self {
        Self::default()
    }

    /// Sweeps incomplete fragments older than `FRAGMENT_TTL`.
    pub fn sweep_expired(&mut self, now: Instant) {
        self.buckets
            .retain(|_, bucket| now.saturating_duration_since(bucket.created_at) <= FRAGMENT_TTL);
    }

    /// Merges one fragment. Returns `Ok(Some(json_value))` once all `sum` fragments arrive,
    /// `Ok(None)` while waiting for remaining fragments, or `Err(reason)` on malformed metadata/JSON.
    pub fn merge(
        &mut self,
        message_id: &str,
        sum: usize,
        seq: usize,
        payload: &[u8],
    ) -> Result<Option<Value>, String> {
        self.sweep_expired(Instant::now());
        if sum == 0 || seq >= sum {
            return Err(format!(
                "invalid event fragment metadata (sum: {sum}, seq: {seq})"
            ));
        }
        if sum == 1 {
            let parsed = serde_json::from_slice::<Value>(payload)
                .map_err(|err| format!("invalid event json payload: {err}"))?;
            return Ok(Some(parsed));
        }

        let bucket = self
            .buckets
            .entry(message_id.to_string())
            .or_insert_with(|| FragmentBucket {
                parts: vec![None; sum],
                created_at: Instant::now(),
            });

        if bucket.parts.len() != sum {
            let expected = bucket.parts.len();
            return Err(format!(
                "invalid event fragment metadata (sum: {sum} differs from first fragment's {expected}, seq: {seq})"
            ));
        }

        bucket.parts[seq] = Some(payload.to_vec());
        let complete = bucket.parts.iter().all(Option::is_some);
        if !complete {
            return Ok(None);
        }

        let finished = self.buckets.remove(message_id).expect("bucket exists");
        let total_len: usize = finished
            .parts
            .iter()
            .filter_map(|p| p.as_ref().map(Vec::len))
            .sum();
        let mut combined = Vec::with_capacity(total_len);
        for part in finished.parts.into_iter().flatten() {
            combined.extend_from_slice(&part);
        }
        let parsed = serde_json::from_slice::<Value>(&combined)
            .map_err(|err| format!("invalid merged event json payload: {err}"))?;
        Ok(Some(parsed))
    }

    pub fn clear(&mut self) {
        self.buckets.clear();
    }
}
