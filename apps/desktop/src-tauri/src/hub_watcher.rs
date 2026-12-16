use crate::bridge::{BridgeState, BridgeTarget};
use futures_util::StreamExt;
use serde_json::Value;
use std::time::Duration;
use tauri::{AppHandle, Manager};
use tauri_plugin_notification::NotificationExt;
use tokio::sync::watch;
use tokio_tungstenite::{
    connect_async,
    tungstenite::{client::IntoClientRequest, Message},
};
use url::Url;

fn build_hub_ws_url(base_url: &str) -> Option<String> {
    let mut parsed = Url::parse(base_url).ok()?;
    let scheme = if parsed.scheme() == "https" { "wss" } else { "ws" };
    parsed.set_scheme(scheme).ok()?;
    Some(format!("{}/ws", parsed.as_str().trim_end_matches('/')))
}

fn hub_origin(base_url: &str) -> Option<String> {
    let parsed = Url::parse(base_url).ok()?;
    let host = parsed.host_str()?;
    let port = parsed.port().map(|p| format!(":{p}")).unwrap_or_default();
    Some(format!("{}://{}{}", parsed.scheme(), host, port))
}

fn handle_hub_event(app: &AppHandle, raw: &str) {
    let Ok(val) = serde_json::from_str::<Value>(raw) else {
        return;
    };
    let ev_type = val.get("type").and_then(|v| v.as_str()).unwrap_or("");
    if ev_type == "task.attention" {
        let notifications_enabled = app
            .state::<crate::DesktopAppState>()
            .config
            .lock()
            .unwrap()
            .desktop_notifications_enabled;
        if !notifications_enabled {
            return;
        }
        if let Some(win) = app.get_webview_window("main") {
            let visible = win.is_visible().unwrap_or(false);
            let focused = win.is_focused().unwrap_or(false);
            if visible && focused {
                return;
            }
        }
        let title = val
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or("Mangosteen 需要处理");
        let body = val.get("body").and_then(|v| v.as_str()).unwrap_or("");
        let mut builder = app.notification().builder().title(title);
        if !body.is_empty() {
            builder = builder.body(body);
        }
        let _ = builder.show();
    }
}

async fn connect_and_watch(
    app: &AppHandle,
    target: &BridgeTarget,
    rx: &mut watch::Receiver<u64>,
) {
    let Some(ws_url) = build_hub_ws_url(&target.base_url) else {
        return;
    };
    let Ok(mut req) = ws_url.into_client_request() else {
        return;
    };
    if let Some(origin) = hub_origin(&target.base_url) {
        if let Ok(hv) = http::HeaderValue::from_str(&origin) {
            req.headers_mut().insert("Origin", hv);
        }
    }
    if let Some(token) = target.bearer_token.as_deref().filter(|t| !t.is_empty()) {
        if let Ok(hv) = http::HeaderValue::from_str(&format!("Bearer {token}")) {
            req.headers_mut().insert("Authorization", hv);
        }
    }

    let Ok((ws_stream, _)) = connect_async(req).await else {
        return;
    };
    let (_, mut read) = ws_stream.split();
    loop {
        tokio::select! {
            _ = rx.changed() => {
                break;
            }
            next = read.next() => {
                match next {
                    Some(Ok(Message::Text(text))) => {
                        handle_hub_event(app, text.as_str());
                    }
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                    _ => {}
                }
            }
        }
    }
}

/// Spawns a resilient background WS watcher that keeps receiving Hub attention events
/// and dispatching native OS notifications even when the main window is hidden in the tray.
pub fn spawn_hub_watcher(app: AppHandle, bridge: BridgeState, mut generation_rx: watch::Receiver<u64>) {
    tauri::async_runtime::spawn(async move {
        loop {
            let target = bridge.get_target().await;
            if let Some(t) = target {
                connect_and_watch(&app, &t, &mut generation_rx).await;
            }
            tokio::select! {
                _ = generation_rx.changed() => {},
                _ = tokio::time::sleep(Duration::from_secs(4)) => {},
            }
        }
    });
}
