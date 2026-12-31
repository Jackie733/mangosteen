//! Cross-platform Mangosteen client brain shared by GPUI desktop and iOS (via UniFFI):
//! multi-node registry, Hub transports (in-process / HTTP+WS / SSH / Noise relay),
//! provisioning, SQLite cache, settings/profile sync, and 60Hz stream coalescing.

// Track 4A — Client Core (settings, profiles, SQLite store, stream coalescing, OS integration)
pub mod app_settings;
pub mod deeplink;
pub mod editors;
pub mod events;
pub mod profiles;
pub mod store;
pub mod stream;

// Track 4B — Client Transport (HubTransport, multi-device registry, watcher, provisioner)
#[cfg(feature = "local-hub")]
pub mod hub_watcher;
#[cfg(feature = "local-hub")]
pub mod provisioner;
#[cfg(feature = "local-hub")]
pub mod registry;
pub mod transport;
