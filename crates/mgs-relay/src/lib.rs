//! Stateless, zero-knowledge Blind E2EE WebSocket Relay for Mangosteen Mobile.
//!
//! Security model:
//! - Never holds Noise keys, never inspects or decrypts business traffic, never persists messages.
//! - Runtimes register via `GET /v1/runtime?mailbox=<16..64-hex>[&token=<RELAY_TOKEN>]`.
//! - Mobile clients dial via `GET /v1/client?mailbox=<16..64-hex>[&token=<RELAY_TOKEN>]`.
//! - Relay bridges opaque binary/text Noise frames between each client WebSocket and a
//!   multiplexed `sessionId` over the target runtime's outbound WebSocket connection.

mod config;
mod protocol;
mod state;
mod ws;

use std::future::Future;
use std::net::SocketAddr;

use axum::Router;
use axum::extract::State;
use axum::http::StatusCode;
use axum::http::header::CONTENT_TYPE;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use thiserror::Error;
use tokio::net::TcpListener;
use tokio::sync::oneshot;
use tracing::info;

pub use config::{
    DEFAULT_HOST, DEFAULT_IDLE_TIMEOUT, DEFAULT_PORT, MAX_FRAME_BYTES, MAX_SESSIONS_PER_MAILBOX,
    RelayConfig, RelayConfigError, SERVICE_NAME, is_valid_mailbox_id, normalize_mailbox_id,
};
pub use protocol::{HealthResponse, RelayErrorDetail, RelayErrorEnvelope, RelayStats};
pub use state::RelayState;

const JSON_CONTENT_TYPE: &str = "application/json; charset=utf-8";

/// Errors returned by [`serve`], [`serve_with_shutdown`], and [`spawn_server`].
#[derive(Debug, Error)]
pub enum RelayError {
    #[error("failed to bind TCP listener on {addr}: {source}")]
    Bind {
        addr: String,
        #[source]
        source: std::io::Error,
    },
    #[error("relay server error: {0}")]
    Serve(#[from] std::io::Error),
}

/// Handle to a running background relay server (primarily for tests and embedded hosting).
pub struct RelayHandle {
    addr: SocketAddr,
    display_host: String,
    state: RelayState,
    shutdown_tx: Option<oneshot::Sender<()>>,
    join_handle: Option<tokio::task::JoinHandle<Result<(), std::io::Error>>>,
}

impl RelayHandle {
    /// Bound socket address.
    pub fn addr(&self) -> SocketAddr {
        self.addr
    }

    /// Bound TCP port.
    pub fn port(&self) -> u16 {
        self.addr.port()
    }

    /// HTTP base URL (e.g. `http://127.0.0.1:8787`).
    pub fn url(&self) -> String {
        format!("http://{}:{}", self.display_host, self.addr.port())
    }

    /// WebSocket v1 base URL (e.g. `ws://127.0.0.1:8787/v1`).
    pub fn ws_base_url(&self) -> String {
        format!("ws://{}:{}/v1", self.display_host, self.addr.port())
    }

    /// Snapshot of currently connected mailboxes and client sessions.
    pub fn stats(&self) -> RelayStats {
        self.state.stats()
    }

    /// Borrow the underlying [`RelayState`].
    pub fn state(&self) -> &RelayState {
        &self.state
    }

    /// Gracefully shut down the relay server and close active WebSocket connections.
    pub async fn shutdown(mut self) {
        self.state.shutdown();
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
        if let Some(handle) = self.join_handle.take() {
            let _ = handle.await;
        }
    }
}

impl Drop for RelayHandle {
    fn drop(&mut self) {
        self.state.shutdown();
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
    }
}

/// Build the Axum [`Router`] for the Mangosteen Blind Relay.
pub fn build_router(state: RelayState) -> Router {
    Router::new()
        .route("/health", get(health_handler))
        .route("/v1/health", get(health_handler))
        .route("/v1/runtime", get(ws::runtime_ws_handler))
        .route("/v1/client", get(ws::client_ws_handler))
        .fallback(not_found_handler)
        .with_state(state)
}

async fn health_handler(State(state): State<RelayState>) -> Response {
    let body = serde_json::to_string(&HealthResponse::from_stats(state.stats()))
        .expect("serialize health response");
    (StatusCode::OK, [(CONTENT_TYPE, JSON_CONTENT_TYPE)], body).into_response()
}

async fn not_found_handler() -> Response {
    (StatusCode::NOT_FOUND, "Not Found").into_response()
}

/// Bind and run the relay server until `SIGINT` or `SIGTERM` is received.
pub async fn serve(config: RelayConfig) -> Result<(), RelayError> {
    serve_with_shutdown(config, shutdown_signal()).await
}

/// Bind and run the relay server until the provided `shutdown` future resolves.
pub async fn serve_with_shutdown<F>(config: RelayConfig, shutdown: F) -> Result<(), RelayError>
where
    F: Future<Output = ()> + Send + 'static,
{
    let bind_addr = config.bind_addr();
    let display_host = config.display_host().to_string();
    let listener = TcpListener::bind(&bind_addr)
        .await
        .map_err(|source| RelayError::Bind {
            addr: bind_addr,
            source,
        })?;
    let local_addr = listener.local_addr()?;
    let url = format!("http://{}:{}", display_host, local_addr.port());
    let ws_base_url = format!("ws://{}:{}/v1", display_host, local_addr.port());

    let state = RelayState::new(config);
    let router = build_router(state.clone());

    info!(
        url = %url,
        ws_base_url = %ws_base_url,
        auth_enabled = state.config().expected_token().is_some(),
        max_frame_bytes = state.config().max_frame_bytes,
        max_sessions_per_mailbox = state.config().max_sessions_per_mailbox,
        idle_timeout_secs = state.config().idle_timeout.as_secs(),
        "[mangosteen-blind-relay] listening on {url} (ws base: {ws_base_url})"
    );

    let state_for_shutdown = state.clone();
    axum::serve(listener, router)
        .with_graceful_shutdown(async move {
            shutdown.await;
            info!("shutdown signal received; closing active relay connections");
            state_for_shutdown.shutdown();
        })
        .await?;

    Ok(())
}

/// Bind and spawn the relay server on a background Tokio task, returning a [`RelayHandle`].
pub async fn spawn_server(config: RelayConfig) -> Result<RelayHandle, RelayError> {
    let bind_addr = config.bind_addr();
    let display_host = config.display_host().to_string();
    let listener = TcpListener::bind(&bind_addr)
        .await
        .map_err(|source| RelayError::Bind {
            addr: bind_addr,
            source,
        })?;
    let addr = listener.local_addr()?;

    let state = RelayState::new(config);
    let router = build_router(state.clone());
    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
    let state_for_shutdown = state.clone();

    let join_handle = tokio::spawn(async move {
        axum::serve(listener, router)
            .with_graceful_shutdown(async move {
                let _ = shutdown_rx.await;
                state_for_shutdown.shutdown();
            })
            .await
    });

    Ok(RelayHandle {
        addr,
        display_host,
        state,
        shutdown_tx: Some(shutdown_tx),
        join_handle: Some(join_handle),
    })
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sig) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sig.recv().await;
        } else {
            std::future::pending::<()>().await;
        }
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        () = ctrl_c => {}
        () = terminate => {}
    }
}
