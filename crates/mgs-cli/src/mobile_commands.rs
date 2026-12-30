//! Mobile v1 pairing, device list/revocation, blind relay, and Bark push CLI commands (`mgs mobile ...`).
//!
//! Mirrors `src/cli/mobile_commands.ts` with 100% parity.

use std::collections::BTreeMap;
use std::path::Path;
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use mgs_core::runtime_lease::ensure_runtime_id;
use mgs_crypto::mobile_auth::{
    MobileBarkConfigInput, MobileConfigPatch, PatchField, compute_relay_mailbox_id,
    ensure_mobile_identity, list_paired_mobile_clients, read_mobile_config,
    revoke_paired_mobile_client, write_mobile_config,
};
use mgs_crypto::noise::format_sas_code;
use mgs_hub::registry::read_daemon_info_in_hub;
use mgs_protocol::{MangosteenError, MangosteenErrorCode, MangosteenResult};
use mgs_server::mobile::crypto_error_to_mangosteen;
use rand::RngCore;
use rand::rngs::OsRng;
use reqwest::Method;
use serde_json::{Value, json};
use url::Url;

use crate::args::{FlagValue, ParsedArgs};
use crate::daemon::is_daemon_healthy;
use crate::helpers::CliContext;
use crate::hub_http::request_local_hub_json;

const MOBILE_USAGE: &str = "\
用法：
  mgs mobile status [--json]
  mgs mobile pair [--read-only] [--allow-deliver] [--projects <id1,id2>] [--ttl <秒>] [--lan <host:port>] [--json]
  mgs mobile approve <inviteId> [--name <显示名>] [--read-only] [--allow-deliver] [--projects <id1,id2>] [--json]
  mgs mobile reject <inviteId> [--json]
  mgs mobile list [--json]
  mgs mobile revoke <clientId> [--json]
  mgs mobile relay set <wssUrl> [--token <secret>] | clear [--json]
  mgs mobile bark set <serverUrl> --key <deviceKey> [--encrypt] [--enc-key <base64url>] | test | clear [--json]";

async fn call_running_hub_mobile(
    method: Method,
    pathname: &str,
    hub_dir: &Path,
    body: Option<&Value>,
) -> MangosteenResult<Option<Value>> {
    let Some(daemon) = read_daemon_info_in_hub(hub_dir) else {
        return Ok(None);
    };
    if !is_daemon_healthy(&daemon, hub_dir).await {
        return Ok(None);
    }
    let host = if !daemon.hostname.trim().is_empty() {
        daemon.hostname.clone()
    } else {
        Url::parse(&daemon.url)
            .ok()
            .and_then(|u| u.host_str().map(ToString::to_string))
            .unwrap_or_else(|| "127.0.0.1".to_string())
    };
    let data = request_local_hub_json(
        &host,
        daemon.port,
        method,
        pathname,
        hub_dir,
        body,
        Duration::from_secs(8),
    )
    .await
    .map_err(|err| MangosteenError::new(MangosteenErrorCode::ExecutionFailed, err.message))?;
    Ok(Some(data))
}

fn parse_policy_flags(flags: &BTreeMap<String, FlagValue>) -> Value {
    let read_only = flags.get("read-only").is_some_and(FlagValue::is_true);
    let allow_deliver = flags.get("allow-deliver").is_some_and(FlagValue::is_true);
    let allowed_project_ids: Vec<String> = flags
        .get("projects")
        .and_then(FlagValue::as_str)
        .map(|raw| {
            raw.split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .collect()
        })
        .unwrap_or_default();
    let project_scope = if allowed_project_ids.is_empty() {
        "all"
    } else {
        "allowlist"
    };
    json!({
        "projectScope": project_scope,
        "allowedProjectIds": allowed_project_ids,
        "canChat": !read_only,
        "canElicit": !read_only,
        "canDeliver": !read_only && allow_deliver,
        "canTerminal": false,
    })
}

fn encode_uri_component(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.as_bytes()).collect()
}

pub async fn execute_mobile_command(
    ctx: &CliContext,
    parsed: &ParsedArgs,
    as_json: bool,
) -> MangosteenResult<i32> {
    let positionals = &parsed.positionals;
    let flags = &parsed.flags;
    let action = positionals.first().map(String::as_str).unwrap_or("status");
    let hub_dir = &ctx.hub_dir;

    match action {
        "status" => {
            if let Some(live) =
                call_running_hub_mobile(Method::GET, "/api/hub/mobile/status", hub_dir, None)
                    .await?
            {
                if as_json {
                    let mut out = live.as_object().cloned().unwrap_or_default();
                    out.insert("serviceReachable".to_string(), Value::Bool(true));
                    ctx.print_json(&Value::Object(out));
                } else {
                    let runtime_id = live.get("runtimeId").and_then(Value::as_str).unwrap_or("");
                    let fingerprint = live
                        .get("fingerprint")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let relay = live.get("relay").and_then(Value::as_object);
                    let relay_str = if relay
                        .and_then(|r| r.get("configured"))
                        .and_then(Value::as_bool)
                        == Some(true)
                    {
                        format!(
                            "{} ({})",
                            relay
                                .and_then(|r| r.get("status"))
                                .and_then(Value::as_str)
                                .unwrap_or(""),
                            relay
                                .and_then(|r| r.get("url"))
                                .and_then(Value::as_str)
                                .unwrap_or("")
                        )
                    } else {
                        "未配置".to_string()
                    };
                    let bark = live.get("bark").and_then(Value::as_object);
                    let bark_str = if bark.and_then(|b| b.get("enabled")).and_then(Value::as_bool)
                        == Some(true)
                    {
                        let enc_part = if bark
                            .and_then(|b| b.get("encrypted"))
                            .and_then(Value::as_bool)
                            == Some(true)
                        {
                            " · AES-256-GCM 加密"
                        } else {
                            ""
                        };
                        format!(
                            "已启用 ({}{enc_part})",
                            bark.and_then(|b| b.get("serverUrl"))
                                .and_then(Value::as_str)
                                .unwrap_or("")
                        )
                    } else {
                        "未启用".to_string()
                    };
                    let clients_len = live
                        .get("clients")
                        .and_then(Value::as_array)
                        .map(Vec::len)
                        .unwrap_or(0);
                    let active_sessions = live
                        .get("activeSessions")
                        .and_then(Value::as_u64)
                        .unwrap_or(0);
                    ctx.write_stdout(&format!(
                        "Mangosteen 移动端配对状态（Runtime 在线）\n  Runtime ID:   {runtime_id}\n  设备指纹:      {fingerprint}\n  盲中继状态:    {relay_str}\n  Bark 推送:    {bark_str}\n  已配对设备:    {clients_len} 台（当前在线会话 {active_sessions} 个）\n"
                    ));
                }
                return Ok(0);
            }

            let identity = ensure_mobile_identity(hub_dir).map_err(crypto_error_to_mangosteen)?;
            let runtime_id = ensure_runtime_id(Some(hub_dir))?;
            let cfg = read_mobile_config(hub_dir).map_err(crypto_error_to_mangosteen)?;
            let clients =
                list_paired_mobile_clients(hub_dir).map_err(crypto_error_to_mangosteen)?;
            let mailbox_id = compute_relay_mailbox_id(&runtime_id, &identity.public_key_b64);
            let offline_status = json!({
                "serviceReachable": false,
                "runtimeId": runtime_id,
                "publicKeyB64": identity.public_key_b64,
                "fingerprint": identity.fingerprint,
                "mailboxId": mailbox_id,
                "relay": {
                    "configured": cfg.relay_url.is_some(),
                    "url": cfg.relay_url,
                    "status": "offline",
                },
                "bark": {
                    "enabled": cfg.bark.as_ref().is_some_and(|b| b.enabled),
                    "serverUrl": cfg.bark.as_ref().map(|b| b.server_url.as_str()),
                    "encrypted": cfg.bark.as_ref().and_then(|b| b.encryption_key_b64.as_ref()).is_some(),
                },
                "clients": clients,
            });
            if as_json {
                ctx.print_json(&offline_status);
            } else {
                let relay_disp = cfg.relay_url.as_deref().unwrap_or("未配置");
                ctx.write_stdout(&format!(
                    "Mangosteen 移动端配对状态（本机 Runtime 未运行）\n  Runtime ID:   {runtime_id}\n  设备指纹:      {}\n  盲中继配置:    {relay_disp}\n  已配对设备:    {} 台\n",
                    identity.fingerprint,
                    clients.len()
                ));
            }
            Ok(0)
        }

        "list" => {
            let clients =
                list_paired_mobile_clients(hub_dir).map_err(crypto_error_to_mangosteen)?;
            if as_json {
                ctx.print_json(&json!({ "clients": clients }));
            } else if clients.is_empty() {
                ctx.write_stdout(
                    "尚未配对任何移动设备（运行 mgs mobile pair 生成一次性配对邀请）。\n",
                );
            } else {
                for c in &clients {
                    let mut perms = Vec::new();
                    perms.push(if c.policy.can_chat {
                        "对话"
                    } else {
                        "只读"
                    });
                    if c.policy.can_elicit {
                        perms.push("审批");
                    }
                    if c.policy.can_deliver {
                        perms.push("交付");
                    }
                    let perm_str = perms.join("/");
                    let scope = match c.policy.project_scope {
                        mgs_crypto::mobile_auth::MobileProjectScope::Allowlist => {
                            format!("白名单({})", c.policy.allowed_project_ids.len())
                        }
                        mgs_crypto::mobile_auth::MobileProjectScope::All => "全部项目".to_string(),
                    };
                    ctx.write_stdout(&format!(
                        "  {}  {}  [{perm_str} · {scope}]  指纹: {}\n",
                        c.id, c.name, c.fingerprint
                    ));
                }
            }
            Ok(0)
        }

        "pair" => {
            let ttl_sec: f64 = parsed
                .flag_str("ttl")
                .and_then(|s| s.parse::<f64>().ok())
                .unwrap_or(300.0);
            let ttl_ms = if ttl_sec.is_finite() && ttl_sec > 0.0 {
                (ttl_sec * 1000.0) as u64
            } else {
                300_000
            };
            let policy = parse_policy_flags(flags);
            let mut body = json!({
                "policy": policy,
                "ttlMs": ttl_ms,
            });
            if let Some(lan) = parsed
                .flag_str("lan")
                .map(str::trim)
                .filter(|s| !s.is_empty())
                && let Some(map) = body.as_object_mut()
            {
                map.insert("lanAddress".to_string(), json!(lan));
            }
            let Some(live) = call_running_hub_mobile(
                Method::POST,
                "/api/hub/mobile/invites",
                hub_dir,
                Some(&body),
            )
            .await?
            else {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::NodeOffline,
                    "本机 Mangosteen Runtime 未运行，请先执行 mgs start 或 mgs serve 后再配对",
                ));
            };
            let invite = live.get("invite").cloned().unwrap_or(Value::Null);
            if as_json {
                ctx.print_json(&json!({ "invite": invite }));
            } else {
                let invite_id = invite.get("inviteId").and_then(Value::as_str).unwrap_or("");
                let uri = invite.get("uri").and_then(Value::as_str).unwrap_or("");
                ctx.write_stdout(&format!(
                    "已生成一次性移动端配对邀请（5 分钟内单次有效，不含长期密钥）：\n  邀请 ID: {invite_id}\n  配对链接: {uri}\n\n在 iPhone App 中扫码或粘贴上方链接后，执行以下命令核对 6 位确认码并批准：\n  mgs mobile status --json   # 查看 6 位 SAS 核对码\n  mgs mobile approve {invite_id}\n"
                ));
            }
            Ok(0)
        }

        "approve" => {
            let invite_id = positionals.get(1).map(|s| s.trim()).unwrap_or("");
            if invite_id.is_empty() {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidInput,
                    "请提供 inviteId（例如 mgs mobile approve inv-...）",
                ));
            }
            let mut body = serde_json::Map::new();
            if let Some(name) = parsed
                .flag_str("name")
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                body.insert("name".to_string(), json!(name));
            }
            if parsed.has_flag("read-only")
                || parsed.has_flag("allow-deliver")
                || parsed.has_flag("projects")
            {
                body.insert("policy".to_string(), parse_policy_flags(flags));
            }
            let path = format!(
                "/api/hub/mobile/invites/{}/approve",
                encode_uri_component(invite_id)
            );
            let Some(live) =
                call_running_hub_mobile(Method::POST, &path, hub_dir, Some(&Value::Object(body)))
                    .await?
            else {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::NodeOffline,
                    "本机 Mangosteen Runtime 未运行",
                ));
            };
            if as_json {
                ctx.print_json(&live);
            } else {
                let sas = live
                    .get("invite")
                    .and_then(|i| i.get("sasCode"))
                    .and_then(Value::as_str)
                    .map(|code| format!("（确认码 {}）", format_sas_code(code)))
                    .unwrap_or_default();
                let client = live.get("client");
                let name = client
                    .and_then(|c| c.get("name"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let cid = client
                    .and_then(|c| c.get("id"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let fp = client
                    .and_then(|c| c.get("fingerprint"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                ctx.write_stdout(&format!(
                    "已批准移动设备配对{sas}：{name} ({cid}) · 指纹 {fp}\n"
                ));
            }
            Ok(0)
        }

        "reject" => {
            let invite_id = positionals.get(1).map(|s| s.trim()).unwrap_or("");
            if invite_id.is_empty() {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidInput,
                    "请提供 inviteId",
                ));
            }
            let path = format!(
                "/api/hub/mobile/invites/{}/reject",
                encode_uri_component(invite_id)
            );
            let Some(live) =
                call_running_hub_mobile(Method::POST, &path, hub_dir, Some(&json!({}))).await?
            else {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::NodeOffline,
                    "本机 Mangosteen Runtime 未运行",
                ));
            };
            if as_json {
                ctx.print_json(&live);
            } else if live.get("rejected").and_then(Value::as_bool) == Some(true) {
                ctx.write_stdout(&format!("已拒绝配对邀请 {invite_id}。\n"));
            } else {
                ctx.write_stdout(&format!("配对邀请 {invite_id} 不存在或已结束。\n"));
            }
            Ok(0)
        }

        "revoke" => {
            let client_id = positionals.get(1).map(|s| s.trim()).unwrap_or("");
            if client_id.is_empty() {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidInput,
                    "请提供要撤销的设备 ID（运行 mgs mobile list 查看）",
                ));
            }
            let path = format!(
                "/api/hub/mobile/clients/{}",
                encode_uri_component(client_id)
            );
            if let Some(live) =
                call_running_hub_mobile(Method::DELETE, &path, hub_dir, None).await?
            {
                if as_json {
                    ctx.print_json(&live);
                } else if live.get("revoked").and_then(Value::as_bool) == Some(true) {
                    let disc = live
                        .get("disconnectedSessions")
                        .and_then(Value::as_u64)
                        .unwrap_or(0);
                    ctx.write_stdout(&format!(
                        "已撤销移动设备 {client_id}，并立即断开 {disc} 个活跃连接。\n"
                    ));
                } else {
                    ctx.write_stdout(&format!("未找到设备 {client_id}。\n"));
                }
                return Ok(0);
            }

            let local_rev = revoke_paired_mobile_client(client_id, hub_dir)
                .map_err(crypto_error_to_mangosteen)?;
            if as_json {
                ctx.print_json(&json!({
                    "revoked": local_rev.revoked,
                    "client": local_rev.client,
                    "disconnectedSessions": 0,
                    "serviceReachable": false,
                }));
            } else if local_rev.revoked {
                ctx.write_stdout(&format!("已从离线配置撤销设备 {client_id}。\n"));
            } else {
                ctx.write_stdout(&format!("未找到设备 {client_id}。\n"));
            }
            Ok(0)
        }

        "relay" => {
            let sub = positionals.get(1).map(String::as_str).unwrap_or("");
            match sub {
                "set" => {
                    let relay_url = positionals.get(2).map(|s| s.trim()).unwrap_or("");
                    if relay_url.is_empty() {
                        return Err(MangosteenError::new(
                            MangosteenErrorCode::InvalidInput,
                            "请提供盲中继地址，例如 mgs mobile relay set wss://relay.example.com/v1",
                        ));
                    }
                    let token_opt = parsed.flag_str("token").map(ToString::to_string);
                    let mut http_patch = json!({ "relayUrl": relay_url });
                    if let Some(ref tok) = token_opt
                        && let Some(map) = http_patch.as_object_mut()
                    {
                        map.insert("relayToken".to_string(), json!(tok));
                    }
                    let live = call_running_hub_mobile(
                        Method::PUT,
                        "/api/hub/mobile/config",
                        hub_dir,
                        Some(&http_patch),
                    )
                    .await?;
                    let reachable = live.is_some();
                    let result = match live {
                        Some(v) => v,
                        None => {
                            let saved = write_mobile_config(
                                MobileConfigPatch {
                                    relay_url: PatchField::Set(relay_url.to_string()),
                                    relay_token: match token_opt {
                                        Some(t) => PatchField::Set(t),
                                        None => PatchField::Unchanged,
                                    },
                                    ..Default::default()
                                },
                                hub_dir,
                            )
                            .map_err(crypto_error_to_mangosteen)?;
                            serde_json::to_value(saved).unwrap_or(Value::Null)
                        }
                    };
                    if as_json {
                        ctx.print_json(&result);
                    } else {
                        let suffix = if reachable {
                            "（已实时重载连接）"
                        } else {
                            "（下次启动 Runtime 生效）"
                        };
                        ctx.write_stdout(&format!("已保存盲中继地址：{relay_url}{suffix}\n"));
                    }
                    Ok(0)
                }
                "clear" => {
                    let http_patch = json!({ "relayUrl": null, "relayToken": null });
                    let live = call_running_hub_mobile(
                        Method::PUT,
                        "/api/hub/mobile/config",
                        hub_dir,
                        Some(&http_patch),
                    )
                    .await?;
                    let result = match live {
                        Some(v) => v,
                        None => {
                            let saved = write_mobile_config(
                                MobileConfigPatch {
                                    relay_url: PatchField::Clear,
                                    relay_token: PatchField::Clear,
                                    ..Default::default()
                                },
                                hub_dir,
                            )
                            .map_err(crypto_error_to_mangosteen)?;
                            serde_json::to_value(saved).unwrap_or(Value::Null)
                        }
                    };
                    if as_json {
                        ctx.print_json(&result);
                    } else {
                        ctx.write_stdout("已清除盲中继配置。\n");
                    }
                    Ok(0)
                }
                _ => Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidInput,
                    MOBILE_USAGE,
                )),
            }
        }

        "bark" => {
            let sub = positionals.get(1).map(String::as_str).unwrap_or("");
            match sub {
                "set" => {
                    let server_url = positionals.get(2).map(|s| s.trim()).unwrap_or("");
                    let device_key = parsed.flag_str("key").map(str::trim).unwrap_or("");
                    if server_url.is_empty() || device_key.is_empty() {
                        return Err(MangosteenError::new(
                            MangosteenErrorCode::InvalidInput,
                            "用法：mgs mobile bark set https://bark.example.com --key <deviceKey> [--encrypt]",
                        ));
                    }
                    let generate_enc = parsed.flag_bool("encrypt");
                    let encryption_key_b64 = match parsed
                        .flag_str("enc-key")
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        Some(explicit) => Some(explicit.to_string()),
                        None if generate_enc => {
                            let mut key = [0u8; 32];
                            OsRng.fill_bytes(&mut key);
                            Some(URL_SAFE_NO_PAD.encode(key))
                        }
                        None => None,
                    };
                    let http_patch = json!({
                        "bark": {
                            "enabled": true,
                            "serverUrl": server_url,
                            "deviceKey": device_key,
                            "encryptionKeyB64": encryption_key_b64,
                        }
                    });
                    let live = call_running_hub_mobile(
                        Method::PUT,
                        "/api/hub/mobile/config",
                        hub_dir,
                        Some(&http_patch),
                    )
                    .await?;
                    let mut result = match live {
                        Some(v) => v,
                        None => {
                            let saved = write_mobile_config(
                                MobileConfigPatch {
                                    bark: PatchField::Set(MobileBarkConfigInput {
                                        enabled: Some(true),
                                        server_url: server_url.to_string(),
                                        device_key: device_key.to_string(),
                                        encryption_key_b64: encryption_key_b64.clone(),
                                        categories: None,
                                    }),
                                    ..Default::default()
                                },
                                hub_dir,
                            )
                            .map_err(crypto_error_to_mangosteen)?;
                            serde_json::to_value(saved).unwrap_or(Value::Null)
                        }
                    };
                    if as_json {
                        if generate_enc
                            && let Some(ref key) = encryption_key_b64
                            && let Some(map) = result.as_object_mut()
                        {
                            map.insert("generatedEncryptionKeyB64".to_string(), json!(key));
                        }
                        ctx.print_json(&result);
                    } else {
                        ctx.write_stdout(&format!("已保存 Bark 推送配置：{server_url}\n"));
                        if generate_enc && let Some(ref key) = encryption_key_b64 {
                            ctx.write_stdout(&format!(
                                "已生成 AES-256-GCM 推送加密密钥（请填入 iPhone Bark App 加密设置）：\n  {key}\n"
                            ));
                        }
                    }
                    Ok(0)
                }
                "test" => {
                    let Some(live) = call_running_hub_mobile(
                        Method::POST,
                        "/api/hub/mobile/bark/test",
                        hub_dir,
                        Some(&json!({})),
                    )
                    .await?
                    else {
                        return Err(MangosteenError::new(
                            MangosteenErrorCode::NodeOffline,
                            "本机 Mangosteen Runtime 未运行",
                        ));
                    };
                    if as_json {
                        ctx.print_json(&live);
                    } else {
                        ctx.write_stdout(&format!("Bark 测试推送结果：{live}\n"));
                    }
                    Ok(0)
                }
                "clear" => {
                    let http_patch = json!({ "bark": null });
                    let live = call_running_hub_mobile(
                        Method::PUT,
                        "/api/hub/mobile/config",
                        hub_dir,
                        Some(&http_patch),
                    )
                    .await?;
                    let result = match live {
                        Some(v) => v,
                        None => {
                            let saved = write_mobile_config(
                                MobileConfigPatch {
                                    bark: PatchField::Clear,
                                    ..Default::default()
                                },
                                hub_dir,
                            )
                            .map_err(crypto_error_to_mangosteen)?;
                            serde_json::to_value(saved).unwrap_or(Value::Null)
                        }
                    };
                    if as_json {
                        ctx.print_json(&result);
                    } else {
                        ctx.write_stdout("已清除 Bark 推送配置。\n");
                    }
                    Ok(0)
                }
                _ => Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidInput,
                    MOBILE_USAGE,
                )),
            }
        }

        _ => Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            MOBILE_USAGE,
        )),
    }
}
