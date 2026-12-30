use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use futures_util::{SinkExt, StreamExt};
use mgs_relay::{MAX_FRAME_BYTES, RelayConfig, RelayHandle, spawn_server};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::header::{AUTHORIZATION, HeaderValue};
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::{Error as WsError, Message};

type WsStream =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

const MAILBOX_A: &str = "0123456789abcdef0123456789abcdef";
const MAILBOX_B: &str = "fedcba9876543210fedcba9876543210";

async fn start_test_relay(config: RelayConfig) -> RelayHandle {
    spawn_server(config.with_host("127.0.0.1").with_port(0))
        .await
        .expect("spawn test relay")
}

struct SimpleHttpResponse {
    status: u16,
    content_type: Option<String>,
    body: String,
}

async fn http_get(
    addr: std::net::SocketAddr,
    path_and_query: &str,
    headers: &[(&str, &str)],
) -> SimpleHttpResponse {
    let mut stream = TcpStream::connect(addr).await.expect("connect tcp");
    let mut req =
        format!("GET {path_and_query} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n");
    for (k, v) in headers {
        req.push_str(&format!("{k}: {v}\r\n"));
    }
    req.push_str("\r\n");
    stream
        .write_all(req.as_bytes())
        .await
        .expect("write http req");

    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).await.expect("read http resp");
    let text = String::from_utf8_lossy(&raw).into_owned();
    let (head, body) = text.split_once("\r\n\r\n").expect("valid http response");
    let mut lines = head.lines();
    let status_line = lines.next().expect("status line");
    let status: u16 = status_line
        .split_whitespace()
        .nth(1)
        .expect("status code")
        .parse()
        .expect("parse status code");

    let mut content_type = None;
    for line in lines {
        if let Some((k, v)) = line.split_once(':')
            && k.eq_ignore_ascii_case("content-type")
        {
            content_type = Some(v.trim().to_string());
        }
    }

    SimpleHttpResponse {
        status,
        content_type,
        body: body.to_string(),
    }
}

async fn recv_msg(ws: &mut WsStream) -> Message {
    tokio::time::timeout(Duration::from_secs(3), ws.next())
        .await
        .expect("timed out waiting for ws message")
        .expect("ws stream ended unexpectedly")
        .expect("ws read error")
}

async fn recv_json(ws: &mut WsStream) -> Value {
    loop {
        match recv_msg(ws).await {
            Message::Text(text) => {
                return serde_json::from_str(text.as_str()).expect("valid json text frame");
            }
            Message::Ping(_) | Message::Pong(_) => continue,
            other => panic!("expected text JSON frame, got {other:?}"),
        }
    }
}

async fn recv_binary(ws: &mut WsStream) -> Vec<u8> {
    loop {
        match recv_msg(ws).await {
            Message::Binary(bytes) => return bytes.to_vec(),
            Message::Ping(_) | Message::Pong(_) => continue,
            other => panic!("expected binary frame, got {other:?}"),
        }
    }
}

async fn recv_close(ws: &mut WsStream) -> (u16, String) {
    loop {
        let next = tokio::time::timeout(Duration::from_secs(3), ws.next())
            .await
            .expect("timed out waiting for close frame");
        match next {
            Some(Ok(Message::Close(Some(cf)))) => {
                return (cf.code.into(), cf.reason.to_string());
            }
            Some(Ok(Message::Close(None))) => return (1005, String::new()),
            Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
            Some(Ok(other)) => panic!("expected Close frame, got {other:?}"),
            Some(Err(err)) => panic!("ws error while waiting for close: {err}"),
            None => panic!("ws stream closed without close frame"),
        }
    }
}

async fn wait_for_stats(
    relay: &RelayHandle,
    online_mailboxes: usize,
    active_client_sessions: usize,
) {
    for _ in 0..100 {
        let s = relay.stats();
        if s.online_mailboxes == online_mailboxes
            && s.active_client_sessions == active_client_sessions
        {
            return;
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    let s = relay.stats();
    panic!(
        "stats did not converge: expected ({online_mailboxes}, {active_client_sessions}), got ({}, {})",
        s.online_mailboxes, s.active_client_sessions
    );
}

#[tokio::test]
async fn health_endpoints_and_404_parity() {
    let relay = start_test_relay(RelayConfig::default()).await;

    for path in ["/health", "/v1/health"] {
        let res = http_get(relay.addr(), path, &[]).await;
        assert_eq!(res.status, 200);
        assert_eq!(
            res.content_type.as_deref(),
            Some("application/json; charset=utf-8")
        );
        let parsed: Value = serde_json::from_str(&res.body).expect("health json");
        assert_eq!(
            parsed,
            json!({
                "ok": true,
                "service": "mangosteen-blind-relay",
                "onlineMailboxes": 0,
                "activeClientSessions": 0
            })
        );
    }

    let not_found = http_get(relay.addr(), "/does-not-exist", &[]).await;
    assert_eq!(not_found.status, 404);
    assert_eq!(not_found.body, "Not Found");

    relay.shutdown().await;
}

#[tokio::test]
async fn auth_token_header_and_query_checks() {
    let relay = start_test_relay(RelayConfig::default().with_token(Some("  relay-sec-99  "))).await;

    // Health stays open without token
    let health = http_get(relay.addr(), "/health", &[]).await;
    assert_eq!(health.status, 200);

    // Missing token -> 401 (even if mailbox is invalid, matching TS validation order!)
    let no_tok = http_get(relay.addr(), "/v1/runtime?mailbox=bad", &[]).await;
    assert_eq!(no_tok.status, 401);
    assert_eq!(no_tok.body, "Unauthorized");

    // Wrong query token -> 401 via WS handshake
    let err = connect_async(format!(
        "{}/runtime?mailbox={MAILBOX_A}&token=wrong",
        relay.ws_base_url()
    ))
    .await
    .expect_err("wrong token must be rejected");
    match err {
        WsError::Http(resp) => {
            assert_eq!(resp.status(), 401);
            let body = String::from_utf8_lossy(resp.body().as_deref().unwrap_or_default());
            assert_eq!(body, "Unauthorized");
        }
        other => panic!("expected HTTP 401 rejection, got {other:?}"),
    }

    // Valid Bearer header (case-insensitive scheme) -> succeeds for runtime
    let mut rt_req = format!("{}/runtime?mailbox={MAILBOX_A}", relay.ws_base_url())
        .into_client_request()
        .expect("runtime ws request");
    rt_req.headers_mut().insert(
        AUTHORIZATION,
        HeaderValue::from_static("bEaReR   relay-sec-99  "),
    );
    let (mut rt_ws, _) = connect_async(rt_req).await.expect("bearer auth runtime");
    wait_for_stats(&relay, 1, 0).await;

    // Valid query token -> succeeds for client
    let (mut client_ws, _) = connect_async(format!(
        "{}/client?mailbox={MAILBOX_A}&token=relay-sec-99",
        relay.ws_base_url()
    ))
    .await
    .expect("query token auth client");

    let open_ev = recv_json(&mut rt_ws).await;
    assert_eq!(open_ev["type"], "session_open");
    wait_for_stats(&relay, 1, 1).await;

    let _ = client_ws.close(None).await;
    let _ = rt_ws.close(None).await;
    relay.shutdown().await;
}

#[tokio::test]
async fn mailbox_validation_upgrade_failure_and_offline_runtime() {
    let relay = start_test_relay(RelayConfig::default()).await;

    // Invalid mailbox IDs -> 400 "Invalid mailbox ID"
    for bad in [
        "",
        "short",
        &"a".repeat(15),
        &"a".repeat(65),
        "0123456789abcdeg",
    ] {
        let res = http_get(relay.addr(), &format!("/v1/runtime?mailbox={bad}"), &[]).await;
        assert_eq!(res.status, 400, "mailbox={bad}");
        assert_eq!(res.body, "Invalid mailbox ID");
    }

    // Valid mailbox on /v1/runtime without WS upgrade headers -> 400 "Upgrade failed"
    let no_upgrade = http_get(
        relay.addr(),
        &format!("/v1/runtime?mailbox={MAILBOX_A}"),
        &[],
    )
    .await;
    assert_eq!(no_upgrade.status, 400);
    assert_eq!(no_upgrade.body, "Upgrade failed");

    // Client connecting to offline mailbox -> 503 JSON runtime_offline
    let offline_http = http_get(
        relay.addr(),
        &format!("/v1/client?mailbox={MAILBOX_A}"),
        &[],
    )
    .await;
    assert_eq!(offline_http.status, 503);
    assert_eq!(
        offline_http.content_type.as_deref(),
        Some("application/json; charset=utf-8")
    );
    let parsed: Value = serde_json::from_str(&offline_http.body).expect("offline json");
    assert_eq!(
        parsed,
        json!({
            "error": {
                "code": "runtime_offline",
                "message": "目标设备当前未连接到中继"
            }
        })
    );

    // Same 503 when dialed via WS client
    let ws_err = connect_async(format!(
        "{}/client?mailbox={MAILBOX_A}",
        relay.ws_base_url()
    ))
    .await
    .expect_err("offline mailbox must reject client");
    match ws_err {
        WsError::Http(resp) => {
            assert_eq!(resp.status(), 503);
            let body: Value = serde_json::from_slice(resp.body().as_deref().unwrap_or_default())
                .expect("ws offline json");
            assert_eq!(body["error"]["code"], "runtime_offline");
        }
        other => panic!("expected HTTP 503 rejection, got {other:?}"),
    }

    // Runtime connects with UPPERCASE mailbox -> normalized to lowercase
    let (mut rt_ws, _) = connect_async(format!(
        "{}/runtime?mailbox={}",
        relay.ws_base_url(),
        MAILBOX_A.to_uppercase()
    ))
    .await
    .expect("uppercase mailbox runtime");
    wait_for_stats(&relay, 1, 0).await;

    // Non-WS HTTP GET on /v1/client while runtime is online -> 400 "Upgrade failed"
    let client_no_upgrade = http_get(
        relay.addr(),
        &format!("/v1/client?mailbox={MAILBOX_A}"),
        &[],
    )
    .await;
    assert_eq!(client_no_upgrade.status, 400);
    assert_eq!(client_no_upgrade.body, "Upgrade failed");

    let _ = rt_ws.close(None).await;
    relay.shutdown().await;
}

#[tokio::test]
async fn pairing_bidirectional_binary_text_and_heartbeat() {
    let relay = start_test_relay(RelayConfig::default()).await;

    let (mut rt_ws, _) = connect_async(format!(
        "{}/runtime?mailbox={MAILBOX_A}",
        relay.ws_base_url()
    ))
    .await
    .expect("runtime connect");
    wait_for_stats(&relay, 1, 0).await;

    // Heartbeat ping -> pong
    rt_ws
        .send(Message::Text(
            json!({ "type": "ping", "ts": 12345 }).to_string().into(),
        ))
        .await
        .expect("send ping");
    let pong = recv_json(&mut rt_ws).await;
    assert_eq!(pong["type"], "pong");
    assert!(pong["ts"].as_u64().expect("pong ts") > 1_700_000_000_000);

    // Connect two concurrent clients on the same mailbox
    let (mut c1, _) = connect_async(format!(
        "{}/client?mailbox={MAILBOX_A}",
        relay.ws_base_url()
    ))
    .await
    .expect("client 1 connect");
    let open1 = recv_json(&mut rt_ws).await;
    assert_eq!(open1["type"], "session_open");
    let sid1 = open1["sessionId"].as_str().expect("sid1").to_string();
    assert!(sid1.starts_with("rs-") && sid1.len() == 19);

    let (mut c2, _) = connect_async(format!(
        "{}/client?mailbox={MAILBOX_A}",
        relay.ws_base_url()
    ))
    .await
    .expect("client 2 connect");
    let open2 = recv_json(&mut rt_ws).await;
    assert_eq!(open2["type"], "session_open");
    let sid2 = open2["sessionId"].as_str().expect("sid2").to_string();
    assert_ne!(sid1, sid2);

    // Health reflects live counts
    let health = http_get(relay.addr(), "/v1/health", &[]).await;
    let health_json: Value = serde_json::from_str(&health.body).expect("health json");
    assert_eq!(health_json["onlineMailboxes"], 1);
    assert_eq!(health_json["activeClientSessions"], 2);

    // Client 1 -> Runtime: arbitrary non-UTF8 binary Noise payload
    let noise_bytes: Vec<u8> = vec![0x02, 0xff, 0x00, 0xde, 0xad, 0xbe, 0xef, 0x42];
    c1.send(Message::Binary(noise_bytes.clone().into()))
        .await
        .expect("c1 send binary");
    let fwd1 = recv_json(&mut rt_ws).await;
    assert_eq!(fwd1["type"], "opaque_frame");
    assert_eq!(fwd1["sessionId"], sid1);
    let decoded1 = BASE64_STANDARD
        .decode(fwd1["dataB64"].as_str().expect("dataB64"))
        .expect("decode b64");
    assert_eq!(decoded1, noise_bytes);

    // Client 2 -> Runtime: text payload forwarded as UTF-8 bytes in dataB64
    c2.send(Message::Text("hello-mangosteen".into()))
        .await
        .expect("c2 send text");
    let fwd2 = recv_json(&mut rt_ws).await;
    assert_eq!(fwd2["type"], "opaque_frame");
    assert_eq!(fwd2["sessionId"], sid2);
    let decoded2 = BASE64_STANDARD
        .decode(fwd2["dataB64"].as_str().expect("dataB64"))
        .expect("decode b64");
    assert_eq!(decoded2, b"hello-mangosteen");

    // Runtime -> Client 1 (via WS Text frame)
    let reply1 = vec![0x03, 0x11, 0x22, 0x33, 0xfe];
    rt_ws
        .send(Message::Text(
            json!({
                "type": "opaque_frame",
                "sessionId": sid1,
                "dataB64": BASE64_STANDARD.encode(&reply1)
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("rt send text opaque_frame");
    assert_eq!(recv_binary(&mut c1).await, reply1);

    // Runtime -> Client 2 (via WS Binary frame containing UTF-8 JSON, matching TS)
    let reply2 = vec![0x04, 0xaa, 0xbb, 0xcc];
    let bin_json = json!({
        "type": "opaque_frame",
        "sessionId": sid2,
        "dataB64": BASE64_STANDARD.encode(&reply2)
    })
    .to_string()
    .into_bytes();
    rt_ws
        .send(Message::Binary(bin_json.into()))
        .await
        .expect("rt send binary json opaque_frame");
    assert_eq!(recv_binary(&mut c2).await, reply2);

    // Malformed runtime JSON is ignored without breaking session
    rt_ws
        .send(Message::Text("not valid json {{{".into()))
        .await
        .expect("send garbage");
    rt_ws
        .send(Message::Text(
            json!({ "type": "opaque_frame", "sessionId": "rs-nonexistent0000", "dataB64": "AA==" })
                .to_string()
                .into(),
        ))
        .await
        .expect("send unknown sid");
    // Session still works
    c1.send(Message::Binary(vec![0x99].into()))
        .await
        .expect("c1 still works");
    let fwd_after = recv_json(&mut rt_ws).await;
    assert_eq!(fwd_after["sessionId"], sid1);
    assert_eq!(fwd_after["dataB64"], BASE64_STANDARD.encode([0x99]));

    let _ = c1.close(None).await;
    let _ = c2.close(None).await;
    let _ = rt_ws.close(None).await;
    relay.shutdown().await;
}

#[tokio::test]
async fn close_propagation_fifo_revocation_and_runtime_disconnect() {
    let relay = start_test_relay(RelayConfig::default()).await;

    let (mut rt_ws, _) = connect_async(format!(
        "{}/runtime?mailbox={MAILBOX_A}",
        relay.ws_base_url()
    ))
    .await
    .expect("runtime connect");

    // 1. Client-initiated close propagates code & reason to runtime
    let (mut c1, _) = connect_async(format!(
        "{}/client?mailbox={MAILBOX_A}",
        relay.ws_base_url()
    ))
    .await
    .expect("c1 connect");
    let sid1 = recv_json(&mut rt_ws).await["sessionId"]
        .as_str()
        .unwrap()
        .to_string();

    c1.close(Some(CloseFrame {
        code: CloseCode::Normal,
        reason: "user closed".into(),
    }))
    .await
    .expect("c1 close");
    let close_ev = recv_json(&mut rt_ws).await;
    assert_eq!(close_ev["type"], "session_close");
    assert_eq!(close_ev["sessionId"], sid1);
    assert_eq!(close_ev["code"], 1000);
    assert_eq!(close_ev["reason"], "user closed");
    wait_for_stats(&relay, 1, 0).await;

    // 2. Runtime sends final opaque_frame immediately followed by session_close(4001)
    //    (mirrors instant client revocation in mobile_e2e.test.ts)
    let (mut c2, _) = connect_async(format!(
        "{}/client?mailbox={MAILBOX_A}",
        relay.ws_base_url()
    ))
    .await
    .expect("c2 connect");
    let sid2 = recv_json(&mut rt_ws).await["sessionId"]
        .as_str()
        .unwrap()
        .to_string();

    let revoked_payload = b"auth_revoked_encrypted_frame".to_vec();
    rt_ws
        .send(Message::Text(
            json!({
                "type": "opaque_frame",
                "sessionId": sid2,
                "dataB64": BASE64_STANDARD.encode(&revoked_payload)
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("send revoked notice");
    rt_ws
        .send(Message::Text(
            json!({
                "type": "session_close",
                "sessionId": sid2,
                "code": 4001,
                "reason": "revoked"
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("send session_close 4001");

    // Client MUST receive the binary frame first, then Close(4001, "revoked")
    assert_eq!(recv_binary(&mut c2).await, revoked_payload);
    let (code, reason) = recv_close(&mut c2).await;
    assert_eq!(code, 4001);
    assert_eq!(reason, "revoked");
    wait_for_stats(&relay, 1, 0).await;

    // Runtime must NOT receive an echoed session_close back
    rt_ws
        .send(Message::Text(json!({ "type": "ping" }).to_string().into()))
        .await
        .expect("send ping");
    let next_rt = recv_json(&mut rt_ws).await;
    assert_eq!(next_rt["type"], "pong");

    // 3. Active runtime disconnect closes all remaining clients with 1013 "runtime disconnected"
    let (mut c3, _) = connect_async(format!(
        "{}/client?mailbox={MAILBOX_A}",
        relay.ws_base_url()
    ))
    .await
    .expect("c3 connect");
    let _ = recv_json(&mut rt_ws).await;
    wait_for_stats(&relay, 1, 1).await;

    rt_ws.close(None).await.expect("rt close");
    let (c3_code, c3_reason) = recv_close(&mut c3).await;
    assert_eq!(c3_code, 1013);
    assert_eq!(c3_reason, "runtime disconnected");
    wait_for_stats(&relay, 0, 0).await;

    relay.shutdown().await;
}

#[tokio::test]
async fn runtime_reconnect_replacement_closes_old_with_4000_and_preserves_mailbox() {
    let relay = start_test_relay(RelayConfig::default()).await;

    let (mut rt1, _) = connect_async(format!(
        "{}/runtime?mailbox={MAILBOX_A}",
        relay.ws_base_url()
    ))
    .await
    .expect("rt1 connect");
    wait_for_stats(&relay, 1, 0).await;

    let (mut client, _) = connect_async(format!(
        "{}/client?mailbox={MAILBOX_A}",
        relay.ws_base_url()
    ))
    .await
    .expect("client connect");
    let sid = recv_json(&mut rt1).await["sessionId"]
        .as_str()
        .unwrap()
        .to_string();
    wait_for_stats(&relay, 1, 1).await;

    // Second runtime takes over the same mailbox
    let (mut rt2, _) = connect_async(format!(
        "{}/runtime?mailbox={MAILBOX_A}",
        relay.ws_base_url()
    ))
    .await
    .expect("rt2 connect");

    let (old_code, old_reason) = recv_close(&mut rt1).await;
    assert_eq!(old_code, 4000);
    assert_eq!(old_reason, "replaced by newer runtime connection");

    // Wait briefly to confirm rt1's close cleanup does NOT tear down rt2 or the client
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(relay.stats().online_mailboxes, 1);
    assert_eq!(relay.stats().active_client_sessions, 1);

    // Existing client's subsequent traffic now routes to rt2
    client
        .send(Message::Binary(vec![0xde, 0xad].into()))
        .await
        .expect("client send to rt2");
    let fwd = recv_json(&mut rt2).await;
    assert_eq!(fwd["type"], "opaque_frame");
    assert_eq!(fwd["sessionId"], sid);
    assert_eq!(fwd["dataB64"], BASE64_STANDARD.encode([0xde, 0xad]));

    // And rt2 can reply to the existing client
    rt2.send(Message::Text(
        json!({
            "type": "opaque_frame",
            "sessionId": sid,
            "dataB64": BASE64_STANDARD.encode([0xbe, 0xef])
        })
        .to_string()
        .into(),
    ))
    .await
    .expect("rt2 send");
    assert_eq!(recv_binary(&mut client).await, vec![0xbe, 0xef]);

    let _ = client.close(None).await;
    let _ = rt2.close(None).await;
    relay.shutdown().await;
}

#[tokio::test]
async fn max_sessions_per_mailbox_enforced_with_429() {
    let relay = start_test_relay(RelayConfig::default().with_max_sessions_per_mailbox(2)).await;

    let (mut rt_a, _) = connect_async(format!(
        "{}/runtime?mailbox={MAILBOX_A}",
        relay.ws_base_url()
    ))
    .await
    .expect("rt A");
    let (mut rt_b, _) = connect_async(format!(
        "{}/runtime?mailbox={MAILBOX_B}",
        relay.ws_base_url()
    ))
    .await
    .expect("rt B");
    wait_for_stats(&relay, 2, 0).await;

    let (mut c1, _) = connect_async(format!(
        "{}/client?mailbox={MAILBOX_A}",
        relay.ws_base_url()
    ))
    .await
    .expect("c1");
    let _ = recv_json(&mut rt_a).await;

    let (mut c2, _) = connect_async(format!(
        "{}/client?mailbox={MAILBOX_A}",
        relay.ws_base_url()
    ))
    .await
    .expect("c2");
    let _ = recv_json(&mut rt_a).await;
    wait_for_stats(&relay, 2, 2).await;

    // 3rd client on MAILBOX_A -> 429 Too Many Requests
    let err = connect_async(format!(
        "{}/client?mailbox={MAILBOX_A}",
        relay.ws_base_url()
    ))
    .await
    .expect_err("3rd session should get 429");
    match err {
        WsError::Http(resp) => {
            assert_eq!(resp.status(), 429);
            let body = String::from_utf8_lossy(resp.body().as_deref().unwrap_or_default());
            assert_eq!(body, "Too many sessions for mailbox");
        }
        other => panic!("expected HTTP 429, got {other:?}"),
    }

    // MAILBOX_B is completely independent and still accepts clients
    let (mut cb1, _) = connect_async(format!(
        "{}/client?mailbox={MAILBOX_B}",
        relay.ws_base_url()
    ))
    .await
    .expect("cb1");
    let _ = recv_json(&mut rt_b).await;

    // Closing c1 frees a slot on MAILBOX_A
    c1.close(None).await.expect("close c1");
    let _ = recv_json(&mut rt_a).await; // session_close
    wait_for_stats(&relay, 2, 2).await;

    let (mut c3, _) = connect_async(format!(
        "{}/client?mailbox={MAILBOX_A}",
        relay.ws_base_url()
    ))
    .await
    .expect("c3 after slot freed");
    let _ = recv_json(&mut rt_a).await;

    let _ = c2.close(None).await;
    let _ = c3.close(None).await;
    let _ = cb1.close(None).await;
    let _ = rt_a.close(None).await;
    let _ = rt_b.close(None).await;
    relay.shutdown().await;
}

#[tokio::test]
async fn oversized_payload_rejected_and_propagates_session_close() {
    let relay = start_test_relay(RelayConfig::default()).await;

    let (mut rt_ws, _) = connect_async(format!(
        "{}/runtime?mailbox={MAILBOX_A}",
        relay.ws_base_url()
    ))
    .await
    .expect("runtime");

    let (mut client, _) = connect_async(format!(
        "{}/client?mailbox={MAILBOX_A}",
        relay.ws_base_url()
    ))
    .await
    .expect("client");
    let sid = recv_json(&mut rt_ws).await["sessionId"]
        .as_str()
        .unwrap()
        .to_string();

    // 64 KiB binary Noise frame (under 128 KiB limit) forwards cleanly
    let ok_payload = vec![0x5a; 64 * 1024];
    client
        .send(Message::Binary(ok_payload.clone().into()))
        .await
        .expect("send 64 KiB");
    let fwd = recv_json(&mut rt_ws).await;
    assert_eq!(fwd["type"], "opaque_frame");
    assert_eq!(
        BASE64_STANDARD
            .decode(fwd["dataB64"].as_str().unwrap())
            .unwrap(),
        ok_payload
    );

    // Oversized payload (> MAX_FRAME_BYTES = 128 KiB) triggers close + session_close to runtime
    let oversized = vec![0xaa; MAX_FRAME_BYTES + 1024];
    let _ = client.send(Message::Binary(oversized.into())).await;

    let close_ev = recv_json(&mut rt_ws).await;
    assert_eq!(close_ev["type"], "session_close");
    assert_eq!(close_ev["sessionId"], sid);
    wait_for_stats(&relay, 1, 0).await;

    // Relay and runtime remain healthy for subsequent clients
    let (mut client2, _) = connect_async(format!(
        "{}/client?mailbox={MAILBOX_A}",
        relay.ws_base_url()
    ))
    .await
    .expect("client2 after oversized");
    let open2 = recv_json(&mut rt_ws).await;
    assert_eq!(open2["type"], "session_open");

    let _ = client2.close(None).await;
    let _ = rt_ws.close(None).await;
    relay.shutdown().await;
}

#[tokio::test]
async fn idle_timeout_closes_inactive_connections_while_heartbeat_keeps_alive() {
    let relay =
        start_test_relay(RelayConfig::default().with_idle_timeout(Duration::from_millis(250)))
            .await;

    // Connect two runtimes: rt_alive sends periodic pings; rt_idle stays silent.
    let (mut rt_alive, _) = connect_async(format!(
        "{}/runtime?mailbox={MAILBOX_A}",
        relay.ws_base_url()
    ))
    .await
    .expect("rt_alive");

    let (mut rt_idle, _) = connect_async(format!(
        "{}/runtime?mailbox={MAILBOX_B}",
        relay.ws_base_url()
    ))
    .await
    .expect("rt_idle");
    wait_for_stats(&relay, 2, 0).await;

    // Keep rt_alive active past the 250ms idle timeout while rt_idle expires.
    for _ in 0..4 {
        tokio::time::sleep(Duration::from_millis(100)).await;
        rt_alive
            .send(Message::Text(json!({ "type": "ping" }).to_string().into()))
            .await
            .expect("send keepalive ping");
        let pong = recv_json(&mut rt_alive).await;
        assert_eq!(pong["type"], "pong");
    }

    let (code, reason) = recv_close(&mut rt_idle).await;
    assert_eq!(code, 1001);
    assert_eq!(reason, "idle timeout");
    wait_for_stats(&relay, 1, 0).await;

    // Idle client session also times out and notifies the active runtime via session_close.
    let (mut client_idle, _) = connect_async(format!(
        "{}/client?mailbox={MAILBOX_A}",
        relay.ws_base_url()
    ))
    .await
    .expect("client_idle");
    let open_ev = recv_json(&mut rt_alive).await;
    assert_eq!(open_ev["type"], "session_open");
    let sid = open_ev["sessionId"].as_str().unwrap().to_string();
    wait_for_stats(&relay, 1, 1).await;

    // Ping rt_alive halfway through so only client_idle expires.
    tokio::time::sleep(Duration::from_millis(130)).await;
    rt_alive
        .send(Message::Text(json!({ "type": "ping" }).to_string().into()))
        .await
        .expect("keepalive ping");
    assert_eq!(recv_json(&mut rt_alive).await["type"], "pong");

    let (c_code, c_reason) = recv_close(&mut client_idle).await;
    assert_eq!(c_code, 1001);
    assert_eq!(c_reason, "idle timeout");

    let close_ev = recv_json(&mut rt_alive).await;
    assert_eq!(close_ev["type"], "session_close");
    assert_eq!(close_ev["sessionId"], sid);
    assert_eq!(close_ev["code"], 1001);
    assert_eq!(close_ev["reason"], "idle timeout");
    wait_for_stats(&relay, 1, 0).await;

    let _ = rt_alive.close(None).await;
    relay.shutdown().await;
}

#[tokio::test]
async fn graceful_shutdown_closes_active_connections() {
    let relay = start_test_relay(RelayConfig::default()).await;

    let (mut rt_ws, _) = connect_async(format!(
        "{}/runtime?mailbox={MAILBOX_A}",
        relay.ws_base_url()
    ))
    .await
    .expect("rt");
    let (mut client_ws, _) = connect_async(format!(
        "{}/client?mailbox={MAILBOX_A}",
        relay.ws_base_url()
    ))
    .await
    .expect("client");
    let _ = recv_json(&mut rt_ws).await;
    wait_for_stats(&relay, 1, 1).await;

    relay.shutdown().await;

    let (c_code, _) = recv_close(&mut client_ws).await;
    let (r_code, _) = recv_close(&mut rt_ws).await;
    assert_eq!(c_code, 1001);
    assert_eq!(r_code, 1001);
}

#[tokio::test]
async fn binary_reads_env_vars_serves_health_and_exits_cleanly() {
    // Reserve an ephemeral port, then drop the listener so the child binary can bind it.
    let probe = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind probe");
    let addr = probe.local_addr().expect("probe addr");
    drop(probe);

    let bin = env!("CARGO_BIN_EXE_mgs-relay");
    let mut child = tokio::process::Command::new(bin)
        .env("RELAY_HOST", "127.0.0.1")
        .env("RELAY_PORT", addr.port().to_string())
        .env("RELAY_TOKEN", "bin-secret-token")
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .expect("spawn mgs-relay binary");

    // Wait for server to come up
    let mut ready = false;
    for _ in 0..80 {
        if TcpStream::connect(addr).await.is_ok() {
            ready = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(ready, "mgs-relay binary did not bind {addr} in time");

    // Verify /health and RELAY_TOKEN enforcement
    let health = http_get(addr, "/health", &[]).await;
    assert_eq!(health.status, 200);
    let parsed: Value = serde_json::from_str(&health.body).expect("health json");
    assert_eq!(parsed["ok"], true);
    assert_eq!(parsed["service"], "mangosteen-blind-relay");

    let unauth = http_get(addr, &format!("/v1/runtime?mailbox={MAILBOX_A}"), &[]).await;
    assert_eq!(unauth.status, 401);

    // Connect a runtime with the configured RELAY_TOKEN
    let (mut rt_ws, _) = connect_async(format!(
        "ws://127.0.0.1:{}/v1/runtime?mailbox={MAILBOX_A}&token=bin-secret-token",
        addr.port()
    ))
    .await
    .expect("runtime connect to binary");
    let health2 = http_get(addr, "/v1/health", &[]).await;
    let parsed2: Value = serde_json::from_str(&health2.body).expect("health2 json");
    assert_eq!(parsed2["onlineMailboxes"], 1);

    // Graceful shutdown via SIGTERM on unix (or kill on non-unix)
    #[cfg(unix)]
    {
        let pid = child.id().expect("child pid").to_string();
        let status = tokio::process::Command::new("kill")
            .args(["-TERM", &pid])
            .status()
            .await
            .expect("send SIGTERM");
        assert!(status.success());

        let (close_code, _) = recv_close(&mut rt_ws).await;
        assert_eq!(close_code, 1001);

        let exit = tokio::time::timeout(Duration::from_secs(5), child.wait())
            .await
            .expect("binary did not exit on SIGTERM")
            .expect("wait child");
        assert!(exit.success(), "expected clean exit on SIGTERM, got {exit}");
    }

    #[cfg(not(unix))]
    {
        let _ = rt_ws.close(None).await;
        let _ = child.kill().await;
    }
}
