//! UniFFI bindings for `mgs_client::transport` (`NoisePairingClient` & `NoiseMobileTransport`).
//!
//! Provides native Swift 6 `async throws` E2EE QR pairing (`Noise_XX` with 6-digit SAS
//! callback verification) and 1-RTT `Noise_IK` mobile transport over direct LAN `/ws/mobile`
//! or `mgs-relay`, with transparent >44 KiB chunking, heartbeat RTT, `stream_resume`,
//! revocation fail-fast, and live event callback listeners.

use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, OnceLock, RwLock};
use std::task::{Context, Poll};
use std::time::Duration;

use mgs_client::transport::{
    HubTransport, MobileConnectionState, MobileRouteKind, MobileSessionAck, NoiseMobileTransport,
    NoisePairingClient, PairedRuntimeEndpoint, PairingOutcome, TransportEvent,
};
use mgs_crypto::mobile_auth::{
    MobileClientPolicy, MobileProjectScope, ParsedPairingUri, compute_relay_mailbox_id,
    parse_pairing_uri,
};
use mgs_crypto::noise::{NOISE_DHLEN, X25519KeyPair, format_sas_code, from_base64_url};
use mgs_protocol::mobile::RoutePreference;
use serde_json::Value;
use tokio::runtime::Runtime;
use tokio::task::{AbortHandle, JoinHandle};

use crate::auth::FfiParsedPairingUri;
use crate::error::FfiError;

static SHARED_RUNTIME: OnceLock<Result<Runtime, String>> = OnceLock::new();

fn shared_runtime() -> Result<&'static Runtime, FfiError> {
    let res = SHARED_RUNTIME.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .thread_name("mgs-ffi-rt")
            .build()
            .map_err(|err| format!("failed to initialize mgs-ffi tokio runtime: {err}"))
    });
    res.as_ref().map_err(|msg| FfiError::ExecutionFailed {
        message: msg.clone(),
    })
}

/// Awaits a spawned Tokio task and aborts it automatically if the Swift `Task` is cancelled.
struct CancellableJoin<T> {
    handle: JoinHandle<T>,
}

impl<T> Drop for CancellableJoin<T> {
    fn drop(&mut self) {
        self.handle.abort();
    }
}

impl<T> Future for CancellableJoin<T> {
    type Output = Result<T, tokio::task::JoinError>;

    fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
        Pin::new(&mut self.handle).poll(cx)
    }
}

async fn run_on_runtime<F, T>(fut: F) -> Result<T, FfiError>
where
    F: Future<Output = Result<T, FfiError>> + Send + 'static,
    T: Send + 'static,
{
    let handle = shared_runtime()?.spawn(fut);
    CancellableJoin { handle }.await.map_err(|err| {
        if err.is_cancelled() {
            FfiError::Cancelled {
                message: "operation cancelled".to_owned(),
            }
        } else {
            FfiError::ExecutionFailed {
                message: format!("async task panicked: {err}"),
            }
        }
    })?
}

fn parse_client_keys(private_key: &[u8]) -> Result<X25519KeyPair, FfiError> {
    Ok(X25519KeyPair::from_private_key(private_key)?)
}

fn parse_ffi_invite(invite: &FfiParsedPairingUri) -> Result<ParsedPairingUri, FfiError> {
    let raw_pk = if !invite.runtime_public_key.is_empty() {
        invite.runtime_public_key.clone()
    } else {
        from_base64_url(&invite.runtime_public_key_b64)?
    };
    if raw_pk.len() != NOISE_DHLEN {
        return Err(FfiError::InvalidInput {
            message: format!(
                "runtime_public_key must be {NOISE_DHLEN} bytes, got {}",
                raw_pk.len()
            ),
        });
    }
    let mut pk = [0u8; NOISE_DHLEN];
    pk.copy_from_slice(&raw_pk);
    Ok(ParsedPairingUri {
        version: invite.version,
        runtime_id: invite.runtime_id.clone(),
        runtime_public_key: pk,
        runtime_public_key_b64: invite.runtime_public_key_b64.clone(),
        invite_id: invite.invite_id.clone(),
        relay_url: invite.relay_url.clone(),
        lan_address: invite.lan_address.clone(),
    })
}

/// Active transport route kind (`lan_direct` vs `blind_relay`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, uniffi::Enum)]
pub enum FfiMobileRouteKind {
    LanDirect,
    BlindRelay,
}

impl From<MobileRouteKind> for FfiMobileRouteKind {
    fn from(kind: MobileRouteKind) -> Self {
        match kind {
            MobileRouteKind::LanDirect => Self::LanDirect,
            MobileRouteKind::BlindRelay => Self::BlindRelay,
        }
    }
}

/// Route selection preference (`automatic` = LAN + Relay fallback, `lanOnly` = LAN only).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, uniffi::Enum)]
pub enum FfiRoutePreference {
    Automatic,
    LanOnly,
}

impl From<RoutePreference> for FfiRoutePreference {
    fn from(pref: RoutePreference) -> Self {
        match pref {
            RoutePreference::Automatic => Self::Automatic,
            RoutePreference::LanOnly => Self::LanOnly,
        }
    }
}

impl From<FfiRoutePreference> for RoutePreference {
    fn from(pref: FfiRoutePreference) -> Self {
        match pref {
            FfiRoutePreference::Automatic => Self::Automatic,
            FfiRoutePreference::LanOnly => Self::LanOnly,
        }
    }
}

/// Authorization scope of a paired mobile device.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, uniffi::Enum)]
pub enum FfiMobileProjectScope {
    All,
    Allowlist,
}

impl From<MobileProjectScope> for FfiMobileProjectScope {
    fn from(scope: MobileProjectScope) -> Self {
        match scope {
            MobileProjectScope::All => Self::All,
            MobileProjectScope::Allowlist => Self::Allowlist,
        }
    }
}

/// Per-device mobile capability policy granted by the host runtime.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiMobileClientPolicy {
    pub project_scope: FfiMobileProjectScope,
    pub allowed_project_ids: Vec<String>,
    pub can_chat: bool,
    pub can_elicit: bool,
    pub can_deliver: bool,
    pub can_terminal: bool,
}

impl From<MobileClientPolicy> for FfiMobileClientPolicy {
    fn from(policy: MobileClientPolicy) -> Self {
        Self {
            project_scope: policy.project_scope.into(),
            allowed_project_ids: policy.allowed_project_ids,
            can_chat: policy.can_chat,
            can_elicit: policy.can_elicit,
            can_deliver: policy.can_deliver,
            can_terminal: policy.can_terminal,
        }
    }
}

/// Connection lifecycle state of [`FfiNoiseMobileTransport`].
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Enum)]
pub enum FfiMobileConnectionState {
    Offline {
        reason: Option<String>,
    },
    Connecting,
    Online {
        route: FfiMobileRouteKind,
        rtt_ms: Option<u64>,
    },
    Revoked {
        reason: String,
    },
}

impl From<MobileConnectionState> for FfiMobileConnectionState {
    fn from(state: MobileConnectionState) -> Self {
        match state {
            MobileConnectionState::Offline { reason } => Self::Offline { reason },
            MobileConnectionState::Connecting => Self::Connecting,
            MobileConnectionState::Online { route, rtt_ms } => Self::Online {
                route: route.into(),
                rtt_ms,
            },
            MobileConnectionState::Revoked { reason } => Self::Revoked { reason },
        }
    }
}

/// Pairing result returned once the host approves a `Noise_XX` pairing request.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiPairingOutcome {
    pub client_id: String,
    pub runtime_id: String,
    pub host_name: String,
    pub policy: FfiMobileClientPolicy,
    pub sas_code: String,
    pub formatted_sas_code: String,
    pub route: FfiMobileRouteKind,
}

impl From<PairingOutcome> for FfiPairingOutcome {
    fn from(outcome: PairingOutcome) -> Self {
        let formatted_sas_code = format_sas_code(&outcome.sas_code);
        Self {
            client_id: outcome.client_id,
            runtime_id: outcome.runtime_id,
            host_name: outcome.host_name,
            policy: outcome.policy.into(),
            sas_code: outcome.sas_code,
            formatted_sas_code,
            route: outcome.route.into(),
        }
    }
}

/// Endpoint configuration for connecting to a previously paired Mangosteen Runtime.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiPairedRuntimeEndpoint {
    pub runtime_id: String,
    pub runtime_public_key_b64: String,
    /// Optional opaque 32-hex mailbox ID; automatically derived if empty.
    pub mailbox_id: String,
    pub lan_address: Option<String>,
    pub relay_url: Option<String>,
    pub relay_token: Option<String>,
    pub route_preference: FfiRoutePreference,
    pub app_version: String,
    pub device_name: String,
}

impl From<FfiPairedRuntimeEndpoint> for PairedRuntimeEndpoint {
    fn from(ep: FfiPairedRuntimeEndpoint) -> Self {
        let mailbox_id = if ep.mailbox_id.trim().is_empty() {
            compute_relay_mailbox_id(&ep.runtime_id, &ep.runtime_public_key_b64)
        } else {
            ep.mailbox_id
        };
        let app_version = if ep.app_version.trim().is_empty() {
            env!("CARGO_PKG_VERSION").to_owned()
        } else {
            ep.app_version
        };
        let device_name = if ep.device_name.trim().is_empty() {
            "Mangosteen Mobile".to_owned()
        } else {
            ep.device_name
        };
        Self {
            runtime_id: ep.runtime_id,
            runtime_public_key_b64: ep.runtime_public_key_b64,
            mailbox_id,
            lan_address: ep.lan_address,
            relay_url: ep.relay_url,
            relay_token: ep.relay_token,
            route_preference: ep.route_preference.into(),
            app_version,
            device_name,
        }
    }
}

/// Handshake acknowledgement returned inside `Noise_IK` message 2 by the host runtime.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiMobileSessionAck {
    pub runtime_id: String,
    pub instance_nonce: String,
    pub host_name: String,
    pub client_id: String,
    pub policy: FfiMobileClientPolicy,
    pub current_seq: u64,
    pub route: FfiMobileRouteKind,
}

impl FfiMobileSessionAck {
    fn from_core(ack: MobileSessionAck, route: MobileRouteKind) -> Self {
        Self {
            runtime_id: ack.runtime_id,
            instance_nonce: ack.instance_nonce,
            host_name: ack.host_name,
            client_id: ack.client_id,
            policy: ack.policy.into(),
            current_seq: ack.current_seq,
            route: route.into(),
        }
    }
}

/// Decrypted Mobile V1 RPC response returned by [`FfiNoiseMobileTransport::rpc_json`].
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiMobileRpcResponse {
    pub req_id: String,
    pub status: u16,
    pub body_json: String,
    pub replayed: Option<bool>,
}

// =============================================================================
// Pairing Callback Interface & Client (`Noise_XX`)
// =============================================================================

/// Swift callback interface invoked with the verified 6-digit SAS code during `Noise_XX` pairing.
#[uniffi::export(callback_interface)]
pub trait FfiPairingCallback: Send + Sync {
    fn on_sas_ready(&self, sas_code: String, formatted_sas_code: String);
}

/// Single-use `Noise_XX_25519_AESGCM_SHA256` QR pairing client over LAN `/ws/mobile`
/// or `mgs-relay`, enforcing QR `rpk` MITM verification and 6-digit SAS confirmation.
#[derive(uniffi::Object)]
pub struct FfiNoisePairingClient {
    invite: ParsedPairingUri,
    client_keys: X25519KeyPair,
    client_name: String,
    relay_token: Option<String>,
}

#[uniffi::export]
impl FfiNoisePairingClient {
    /// Creates a pairing client from a raw `mangosteen://pair#...` QR URI string.
    #[uniffi::constructor]
    pub fn from_uri(
        raw_uri: String,
        client_private_key: Vec<u8>,
        client_name: String,
        relay_token: Option<String>,
    ) -> Result<Arc<Self>, FfiError> {
        let invite = parse_pairing_uri(&raw_uri)?;
        let client_keys = parse_client_keys(&client_private_key)?;
        Ok(Arc::new(Self {
            invite,
            client_keys,
            client_name,
            relay_token,
        }))
    }

    /// Creates a pairing client from a previously parsed [`FfiParsedPairingUri`].
    #[uniffi::constructor]
    pub fn new(
        invite: FfiParsedPairingUri,
        client_private_key: Vec<u8>,
        client_name: String,
        relay_token: Option<String>,
    ) -> Result<Arc<Self>, FfiError> {
        let core_invite = parse_ffi_invite(&invite)?;
        let client_keys = parse_client_keys(&client_private_key)?;
        Ok(Arc::new(Self {
            invite: core_invite,
            client_keys,
            client_name,
            relay_token,
        }))
    }

    /// Returns the parsed QR pairing invite metadata.
    pub fn invite(&self) -> FfiParsedPairingUri {
        self.invite.clone().into()
    }

    /// Pairs using candidate routes from the QR invite (LAN first, then Blind Relay fallback).
    pub async fn pair(
        &self,
        callback: Box<dyn FfiPairingCallback>,
    ) -> Result<FfiPairingOutcome, FfiError> {
        let invite = self.invite.clone();
        let keys = self.client_keys.clone();
        let client_name = self.client_name.clone();
        let relay_token = self.relay_token.clone();
        run_pairing_with_callback(invite, keys, client_name, relay_token, callback).await
    }

    /// Pairs strictly over direct LAN `/ws/mobile` (using `lan_address_override` if provided,
    /// otherwise the invite's `lan_address`).
    pub async fn pair_over_lan(
        &self,
        lan_address_override: Option<String>,
        callback: Box<dyn FfiPairingCallback>,
    ) -> Result<FfiPairingOutcome, FfiError> {
        let mut invite = self.invite.clone();
        if let Some(lan) = lan_address_override
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
        {
            invite.lan_address = Some(lan);
        }
        invite.relay_url = None;
        let keys = self.client_keys.clone();
        let client_name = self.client_name.clone();
        run_pairing_with_callback(invite, keys, client_name, None, callback).await
    }

    /// Pairs strictly over `mgs-relay` (using optional `relay_url_override` / `relay_token_override`,
    /// otherwise the invite's `relay_url` and configured `relay_token`).
    pub async fn pair_over_relay(
        &self,
        relay_url_override: Option<String>,
        relay_token_override: Option<String>,
        callback: Box<dyn FfiPairingCallback>,
    ) -> Result<FfiPairingOutcome, FfiError> {
        let mut invite = self.invite.clone();
        if let Some(relay) = relay_url_override
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
        {
            invite.relay_url = Some(relay);
        }
        invite.lan_address = None;
        let keys = self.client_keys.clone();
        let client_name = self.client_name.clone();
        let token = relay_token_override.or_else(|| self.relay_token.clone());
        run_pairing_with_callback(invite, keys, client_name, token, callback).await
    }
}

async fn run_pairing_with_callback(
    invite: ParsedPairingUri,
    client_keys: X25519KeyPair,
    client_name: String,
    relay_token: Option<String>,
    callback: Box<dyn FfiPairingCallback>,
) -> Result<FfiPairingOutcome, FfiError> {
    let cb: Arc<dyn FfiPairingCallback> = Arc::from(callback);
    run_on_runtime(async move {
        let client = NoisePairingClient::new(invite, client_keys, client_name, relay_token);
        let outcome = client
            .pair(move |sas| {
                let cb_inner = Arc::clone(&cb);
                async move {
                    let formatted = format_sas_code(&sas);
                    let _ = tokio::task::spawn_blocking(move || {
                        cb_inner.on_sas_ready(sas, formatted);
                    })
                    .await;
                }
            })
            .await
            .map_err(FfiError::from)?;
        Ok(outcome.into())
    })
    .await
}

// =============================================================================
// Live Mobile Event Listener & Transport (`Noise_IK`)
// =============================================================================

/// Swift callback interface receiving decrypted stream events, connection state transitions,
/// and revocation notifications from [`FfiNoiseMobileTransport`].
#[uniffi::export(callback_interface)]
pub trait FfiMobileEventListener: Send + Sync {
    fn on_event_json(&self, event_json: String);
    fn on_state_changed(&self, state: FfiMobileConnectionState);
    fn on_revoked(&self, reason: String);
}

type SharedListenerSlot = Arc<RwLock<Option<Arc<dyn FfiMobileEventListener>>>>;

/// Native Rust `Noise_IK_25519_AESGCM_SHA256` 1-RTT E2EE mobile transport over direct LAN
/// `/ws/mobile` or `mgs-relay`, exposed to Swift 6 via UniFFI.
#[derive(uniffi::Object)]
pub struct FfiNoiseMobileTransport {
    transport: NoiseMobileTransport,
    listener: SharedListenerSlot,
    bridge_abort: AbortHandle,
}

impl Drop for FfiNoiseMobileTransport {
    fn drop(&mut self) {
        self.bridge_abort.abort();
        let transport = self.transport.clone();
        if let Ok(rt) = shared_runtime() {
            rt.spawn(async move {
                transport.disconnect().await;
            });
        }
    }
}

async fn notify_state_async(listener: &SharedListenerSlot, state: FfiMobileConnectionState) {
    let cb = listener.read().ok().and_then(|g| g.clone());
    if let Some(cb) = cb {
        let _ = tokio::task::spawn_blocking(move || {
            cb.on_state_changed(state);
        })
        .await;
    }
}

#[uniffi::export]
impl FfiNoiseMobileTransport {
    /// Creates a new `Noise_IK` mobile transport for a paired runtime endpoint.
    #[uniffi::constructor]
    pub fn new(
        endpoint: FfiPairedRuntimeEndpoint,
        client_private_key: Vec<u8>,
        discovered_lan_address: Option<String>,
        listener: Option<Box<dyn FfiMobileEventListener>>,
    ) -> Result<Arc<Self>, FfiError> {
        let client_keys = parse_client_keys(&client_private_key)?;
        let core_endpoint: PairedRuntimeEndpoint = endpoint.into();
        let transport =
            NoiseMobileTransport::new(core_endpoint, client_keys, discovered_lan_address);
        let listener_slot: SharedListenerSlot = Arc::new(RwLock::new(listener.map(Arc::from)));

        let rt = shared_runtime()?;
        let sub_transport = transport.clone();
        let sub_listener = Arc::clone(&listener_slot);

        // Subscribe immediately on the shared runtime so connect/revocation/stream events are never missed.
        let (ready_tx, ready_rx) = std::sync::mpsc::sync_channel::<Result<(), FfiError>>(1);
        let bridge_handle = rt.spawn(async move {
            let mut sub = match sub_transport.subscribe_events().await {
                Ok(s) => {
                    let _ = ready_tx.send(Ok(()));
                    s
                }
                Err(err) => {
                    let _ = ready_tx.send(Err(err.into()));
                    return;
                }
            };

            while let Some(ev) = sub.recv().await {
                let cb = sub_listener.read().ok().and_then(|g| g.clone());
                let Some(cb) = cb else {
                    continue;
                };
                match ev {
                    TransportEvent::Connected { route, rtt_ms } => {
                        let next_state = FfiMobileConnectionState::Online {
                            route: route.unwrap_or(MobileRouteKind::LanDirect).into(),
                            rtt_ms,
                        };
                        let _ = tokio::task::spawn_blocking(move || {
                            cb.on_state_changed(next_state);
                        })
                        .await;
                    }
                    TransportEvent::Disconnected { reason } => {
                        if !sub_transport.state().is_revoked() {
                            let next_state = FfiMobileConnectionState::Offline { reason };
                            let _ = tokio::task::spawn_blocking(move || {
                                cb.on_state_changed(next_state);
                            })
                            .await;
                        }
                    }
                    TransportEvent::AuthRevoked { reason } => {
                        let state_reason = reason.clone();
                        let _ = tokio::task::spawn_blocking(move || {
                            cb.on_state_changed(FfiMobileConnectionState::Revoked {
                                reason: state_reason,
                            });
                            cb.on_revoked(reason);
                        })
                        .await;
                    }
                    other @ (TransportEvent::HubEvent { .. }
                    | TransportEvent::CaughtUp { .. }
                    | TransportEvent::ResyncRequired { .. }) => {
                        if let Ok(json_str) = serde_json::to_string(&other) {
                            let _ = tokio::task::spawn_blocking(move || {
                                cb.on_event_json(json_str);
                            })
                            .await;
                        }
                    }
                }
            }
        });

        match ready_rx.recv_timeout(Duration::from_secs(5)) {
            Ok(Ok(())) => {}
            Ok(Err(err)) => {
                bridge_handle.abort();
                return Err(err);
            }
            Err(_) => {
                bridge_handle.abort();
                return Err(FfiError::ExecutionFailed {
                    message: "timed out starting mobile event listener bridge".to_owned(),
                });
            }
        }

        Ok(Arc::new(Self {
            transport,
            listener: listener_slot,
            bridge_abort: bridge_handle.abort_handle(),
        }))
    }

    /// Replaces or clears the live event listener callback.
    pub fn set_event_listener(
        &self,
        listener: Option<Box<dyn FfiMobileEventListener>>,
    ) -> Result<(), FfiError> {
        let mut guard = self
            .listener
            .write()
            .map_err(|_| FfiError::ExecutionFailed {
                message: "mobile event listener lock poisoned".to_owned(),
            })?;
        *guard = listener.map(Arc::from);
        Ok(())
    }

    /// Updates endpoint settings and optional Bonjour-discovered LAN address.
    pub fn update_endpoint(
        &self,
        endpoint: FfiPairedRuntimeEndpoint,
        discovered_lan_address: Option<String>,
    ) {
        self.transport
            .update_endpoint(endpoint.into(), discovered_lan_address);
    }

    /// Returns the current connection state synchronously.
    pub fn state(&self) -> FfiMobileConnectionState {
        self.transport.state().into()
    }

    /// Returns the active route (`LanDirect` or `BlindRelay`) if currently connected.
    pub async fn active_route(&self) -> Option<FfiMobileRouteKind> {
        let transport = self.transport.clone();
        run_on_runtime(async move { Ok(transport.active_route().await.map(Into::into)) })
            .await
            .ok()
            .flatten()
    }

    /// Returns the latest `Noise_IK` session acknowledgement if connected.
    pub async fn session_ack(&self) -> Option<FfiMobileSessionAck> {
        let transport = self.transport.clone();
        run_on_runtime(async move {
            let ack = transport.session_ack().await;
            let route = transport
                .active_route()
                .await
                .unwrap_or(MobileRouteKind::LanDirect);
            Ok(ack.map(|a| FfiMobileSessionAck::from_core(a, route)))
        })
        .await
        .ok()
        .flatten()
    }

    /// Establishes a 1-RTT `Noise_IK` session over direct LAN `/ws/mobile` or `mgs-relay`.
    pub async fn connect(&self) -> Result<FfiMobileSessionAck, FfiError> {
        let transport = self.transport.clone();
        let listener = Arc::clone(&self.listener);
        run_on_runtime(async move {
            notify_state_async(&listener, FfiMobileConnectionState::Connecting).await;
            let ack = match transport.connect().await {
                Ok(ack) => ack,
                Err(err) => {
                    if !transport.state().is_revoked() {
                        notify_state_async(
                            &listener,
                            FfiMobileConnectionState::Offline {
                                reason: Some(err.to_string()),
                            },
                        )
                        .await;
                    }
                    return Err(err.into());
                }
            };
            let route = transport
                .active_route()
                .await
                .unwrap_or(MobileRouteKind::LanDirect);
            Ok(FfiMobileSessionAck::from_core(ack, route))
        })
        .await
    }

    /// Reconnects with bounded exponential backoff, failing fast if the client is revoked.
    pub async fn reconnect_with_backoff(
        &self,
        max_attempts: u32,
        initial_delay_ms: u64,
        max_delay_ms: u64,
    ) -> Result<FfiMobileSessionAck, FfiError> {
        let transport = self.transport.clone();
        let listener = Arc::clone(&self.listener);
        run_on_runtime(async move {
            notify_state_async(&listener, FfiMobileConnectionState::Connecting).await;
            let ack = match transport
                .reconnect_with_backoff(
                    max_attempts as usize,
                    Duration::from_millis(initial_delay_ms),
                    Duration::from_millis(max_delay_ms),
                )
                .await
            {
                Ok(ack) => ack,
                Err(err) => {
                    if !transport.state().is_revoked() {
                        notify_state_async(
                            &listener,
                            FfiMobileConnectionState::Offline {
                                reason: Some(err.to_string()),
                            },
                        )
                        .await;
                    }
                    return Err(err.into());
                }
            };
            let route = transport
                .active_route()
                .await
                .unwrap_or(MobileRouteKind::LanDirect);
            Ok(FfiMobileSessionAck::from_core(ack, route))
        })
        .await
    }

    /// Sends a Mobile V1 RPC request over the encrypted Noise tunnel, transparently chunking
    /// payloads > 44 KiB and reassembling chunked responses.
    pub async fn rpc_json(
        &self,
        method: String,
        path: String,
        body_json: Option<String>,
        idempotency_key: Option<String>,
    ) -> Result<FfiMobileRpcResponse, FfiError> {
        let body: Option<Value> = match body_json {
            Some(raw) if !raw.trim().is_empty() => Some(serde_json::from_str(&raw).map_err(
                |err| FfiError::InvalidInput {
                    message: format!("invalid RPC body JSON: {err}"),
                },
            )?),
            _ => None,
        };
        let transport = self.transport.clone();
        run_on_runtime(async move {
            let resp = transport
                .rpc_request(&method, &path, body, idempotency_key)
                .await
                .map_err(FfiError::from)?;
            let body_json =
                serde_json::to_string(&resp.body).map_err(|err| FfiError::CorruptRecord {
                    message: format!("failed to serialize RPC response body: {err}"),
                })?;
            Ok(FfiMobileRpcResponse {
                req_id: resp.req_id,
                status: resp.status,
                body_json,
                replayed: resp.replayed,
            })
        })
        .await
    }

    /// Sends an encrypted heartbeat ping and returns round-trip latency in milliseconds.
    pub async fn ping_rtt_ms(&self) -> Result<u64, FfiError> {
        let transport = self.transport.clone();
        run_on_runtime(async move { transport.ping().await.map_err(FfiError::from) }).await
    }

    /// Sends `stream_resume` over the active Noise tunnel to replay missed live events.
    pub async fn stream_resume(
        &self,
        instance_nonce: Option<String>,
        since_seq: Option<u64>,
    ) -> Result<(), FfiError> {
        let transport = self.transport.clone();
        run_on_runtime(async move {
            transport
                .resume_events(instance_nonce.as_deref(), since_seq)
                .await
                .map_err(FfiError::from)
        })
        .await
    }

    /// Cleanly closes the active Noise WebSocket session and transitions to Offline.
    pub async fn disconnect(&self) -> Result<(), FfiError> {
        let transport = self.transport.clone();
        let handle = shared_runtime()?.spawn(async move {
            transport.disconnect().await;
        });
        handle.await.map_err(|err| FfiError::ExecutionFailed {
            message: format!("disconnect task failed: {err}"),
        })
    }
}
