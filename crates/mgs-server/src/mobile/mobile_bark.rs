//! Bark push notification dispatcher with AES-256-GCM E2EE ciphertext encryption and
//! desensitized copy that never leaks project names, code, or chat body.
//!
//! Mirrors `src/server/mobile/mobile_bark.ts`.

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use mgs_crypto::mobile_auth::{MobileBarkCategories, MobileBarkConfig};
use mgs_crypto::noise::{from_base64_url, sha256};
use rand::{RngCore, rngs::OsRng};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use url::form_urlencoded;

const BARK_TIMEOUT_MS: u64 = 6_000;
const DEDUP_WINDOW_MS: i64 = 15_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MobilePushCategory {
    Approval,
    Failure,
    Finished,
}

impl MobilePushCategory {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Approval => "approval",
            Self::Failure => "failure",
            Self::Finished => "finished",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MobilePushTrigger {
    pub category: MobilePushCategory,
    pub runtime_id: String,
    pub project_id: Option<String>,
    pub task_id: String,
    pub elicitation_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MobileBarkNotifyResult {
    pub sent: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skipped_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

pub struct BarkHttpResponse {
    pub status: u16,
    pub body_text: String,
}

pub type BarkFetchFuture = Pin<Box<dyn Future<Output = Result<BarkHttpResponse, String>> + Send>>;
pub type BarkFetchFn = Arc<dyn Fn(String, Value) -> BarkFetchFuture + Send + Sync>;

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn desensitized_copy(category: MobilePushCategory) -> (&'static str, &'static str, &'static str) {
    match category {
        MobilePushCategory::Approval => (
            "Mangosteen",
            "有一项操作或提问等待你的确认",
            "timeSensitive",
        ),
        MobilePushCategory::Failure => (
            "Mangosteen",
            "有一项任务遇到异常或审查问题需要处理",
            "timeSensitive",
        ),
        MobilePushCategory::Finished => ("Mangosteen", "有一项任务已就绪，可查看或交付", "active"),
    }
}

/// Builds a Custom URL Scheme deep link (`mangosteen://open?...`) handled directly by the native iOS app.
pub fn build_mobile_deep_link(trigger: &MobilePushTrigger) -> String {
    let mut ser = form_urlencoded::Serializer::new(String::new());
    ser.append_pair("v", "1");
    ser.append_pair("rid", &trigger.runtime_id);
    if let Some(pid) = trigger.project_id.as_deref()
        && !pid.is_empty()
    {
        ser.append_pair("pid", pid);
    }
    ser.append_pair("tid", &trigger.task_id);
    if let Some(eid) = trigger.elicitation_id.as_deref()
        && !eid.is_empty()
    {
        ser.append_pair("eid", eid);
    }
    ser.append_pair("kind", trigger.category.as_str());
    format!("mangosteen://open?{}", ser.finish())
}

/// Encrypts a Bark push JSON payload with AES-256-GCM matching Bark's Notification Service Extension format.
pub fn encrypt_bark_payload_aes_gcm(
    inner_payload: &Value,
    encryption_key_b64: &str,
) -> Result<(String, String), String> {
    let key_bytes = from_base64_url(encryption_key_b64).map_err(|e| e.to_string())?;
    if key_bytes.len() != 32 {
        return Err("Bark AES-256-GCM key must be 32 bytes".to_string());
    }
    const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    let mut rand_bytes = [0u8; 12];
    OsRng.fill_bytes(&mut rand_bytes);
    let mut iv_bytes = [0u8; 12];
    for (i, b) in rand_bytes.iter().enumerate() {
        iv_bytes[i] = ALPHABET[(*b as usize) % ALPHABET.len()];
    }
    let iv = String::from_utf8(iv_bytes.to_vec()).expect("ascii iv");

    let cipher = Aes256Gcm::new_from_slice(&key_bytes).map_err(|e| e.to_string())?;
    let nonce = Nonce::from_slice(&iv_bytes);
    let plaintext = serde_json::to_vec(inner_payload).map_err(|e| e.to_string())?;
    let ciphertext_with_tag = cipher
        .encrypt(nonce, plaintext.as_slice())
        .map_err(|e| e.to_string())?;
    Ok((BASE64_STANDARD.encode(&ciphertext_with_tag), iv))
}

#[derive(Clone)]
pub struct MobileBarkDispatcher {
    last_sent_by_key: Arc<Mutex<HashMap<String, i64>>>,
    fetch_impl: Option<BarkFetchFn>,
    http_client: reqwest::Client,
}

impl Default for MobileBarkDispatcher {
    fn default() -> Self {
        Self::new(None)
    }
}

impl MobileBarkDispatcher {
    pub fn new(fetch_impl: Option<BarkFetchFn>) -> Self {
        let http_client = reqwest::Client::builder()
            .timeout(Duration::from_millis(BARK_TIMEOUT_MS))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            last_sent_by_key: Arc::new(Mutex::new(HashMap::new())),
            fetch_impl,
            http_client,
        }
    }

    pub async fn notify(
        &self,
        config: Option<&MobileBarkConfig>,
        trigger: &MobilePushTrigger,
        skip_dedup: bool,
    ) -> MobileBarkNotifyResult {
        let Some(cfg) = config else {
            return MobileBarkNotifyResult {
                sent: false,
                skipped_reason: Some("disabled".to_string()),
                status: None,
                error: None,
            };
        };
        if !cfg.enabled {
            return MobileBarkNotifyResult {
                sent: false,
                skipped_reason: Some("disabled".to_string()),
                status: None,
                error: None,
            };
        }
        let cats = cfg
            .categories
            .clone()
            .unwrap_or_else(MobileBarkCategories::default);
        let category_enabled = match trigger.category {
            MobilePushCategory::Approval => cats.approval,
            MobilePushCategory::Failure => cats.failure,
            MobilePushCategory::Finished => cats.finished,
        };
        if !category_enabled {
            return MobileBarkNotifyResult {
                sent: false,
                skipped_reason: Some("category_disabled".to_string()),
                status: None,
                error: None,
            };
        }

        let dedup_key = format!(
            "{}:{}:{}:{}",
            trigger.runtime_id,
            trigger.task_id,
            trigger.category.as_str(),
            trigger.elicitation_id.as_deref().unwrap_or("")
        );
        let now = now_ms();
        if !skip_dedup {
            let mut map = self
                .last_sent_by_key
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(&prev) = map.get(&dedup_key)
                && now - prev < DEDUP_WINDOW_MS
            {
                return MobileBarkNotifyResult {
                    sent: false,
                    skipped_reason: Some("deduplicated".to_string()),
                    status: None,
                    error: None,
                };
            }
            map.insert(dedup_key, now);
            if map.len() > 512 {
                map.retain(|_, ts| now - *ts < DEDUP_WINDOW_MS);
            }
        }

        let (title, body, level) = desensitized_copy(trigger.category);
        let deep_link = build_mobile_deep_link(trigger);
        let hash_input = format!("{}:{}", trigger.runtime_id, trigger.task_id);
        let group_hash = hex::encode(&sha256(hash_input.as_bytes())[..4]);

        let inner_payload = json!({
            "title": title,
            "body": body,
            "level": level,
            "group": format!("mgs-{group_hash}"),
            "url": deep_link,
            "isArchive": 0,
        });

        let request_body = if let Some(enc_key) = cfg
            .encryption_key_b64
            .as_deref()
            .filter(|k| !k.trim().is_empty())
        {
            match encrypt_bark_payload_aes_gcm(&inner_payload, enc_key) {
                Ok((ciphertext, iv)) => json!({
                    "device_key": cfg.device_key,
                    "ciphertext": ciphertext,
                    "iv": iv,
                }),
                Err(err) => {
                    return MobileBarkNotifyResult {
                        sent: false,
                        skipped_reason: None,
                        status: None,
                        error: Some(err),
                    };
                }
            }
        } else {
            json!({
                "device_key": cfg.device_key,
                "title": title,
                "body": body,
                "level": level,
                "group": format!("mgs-{group_hash}"),
                "url": deep_link,
                "isArchive": 0,
            })
        };

        let endpoint = format!("{}/push", cfg.server_url.trim_end_matches('/'));
        let resp_res = if let Some(custom_fetch) = &self.fetch_impl {
            custom_fetch(endpoint, request_body).await
        } else {
            match self
                .http_client
                .post(&endpoint)
                .header("Content-Type", "application/json; charset=utf-8")
                .json(&request_body)
                .send()
                .await
            {
                Ok(res) => {
                    let status = res.status().as_u16();
                    let body_text = res.text().await.unwrap_or_default();
                    Ok(BarkHttpResponse { status, body_text })
                }
                Err(err) => Err(err.to_string()),
            }
        };

        match resp_res {
            Ok(res) if (200..300).contains(&res.status) => MobileBarkNotifyResult {
                sent: true,
                skipped_reason: None,
                status: Some(res.status),
                error: None,
            },
            Ok(res) => {
                let preview: String = res.body_text.chars().take(120).collect();
                let suffix = if preview.is_empty() {
                    String::new()
                } else {
                    format!(": {preview}")
                };
                MobileBarkNotifyResult {
                    sent: false,
                    skipped_reason: None,
                    status: Some(res.status),
                    error: Some(format!("Bark 返回 HTTP {}{suffix}", res.status)),
                }
            }
            Err(err) => MobileBarkNotifyResult {
                sent: false,
                skipped_reason: None,
                status: None,
                error: Some(err),
            },
        }
    }
}
