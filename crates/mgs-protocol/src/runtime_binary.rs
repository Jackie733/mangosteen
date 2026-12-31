//! Runtime build metadata, hub protocol version, and release target resolution.
//!
//! Mirrors `src/core/runtime_binary.ts`.

use serde::{Deserialize, Serialize};

pub const HUB_PROTOCOL_VERSION: u32 = 1;

pub const DEFAULT_GITHUB_REPO: &str = "Jackie733/mangosteen";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InstallMode {
    Binary,
    Source,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeBuildMetadata {
    pub version: String,
    pub commit: String,
    pub build_time: String,
    pub install_mode: InstallMode,
    pub protocol_version: u32,
}

/// Maps a platform + architecture pair to the canonical Mangosteen release binary asset name.
///
/// Accepts both Node.js identifiers (`"darwin"`, `"linux"`, `"win32"` + `"x64"`, `"arm64"`)
/// and Rust `std::env::consts::{OS, ARCH}` identifiers (`"macos"`, `"windows"` + `"x86_64"`, `"aarch64"`).
pub fn resolve_release_target_name(platform: &str, arch: &str) -> Option<&'static str> {
    match (platform, arch) {
        ("darwin" | "macos", "arm64" | "aarch64") => Some("mgs-darwin-arm64"),
        ("darwin" | "macos", "x64" | "x86_64") => Some("mgs-darwin-x64"),
        ("linux", "x64" | "x86_64") => Some("mgs-linux-x64"),
        ("linux", "arm64" | "aarch64") => Some("mgs-linux-arm64"),
        ("win32" | "windows", "x64" | "x86_64") => Some("mgs-windows-x64.exe"),
        ("win32" | "windows", "arm64" | "aarch64") => Some("mgs-windows-arm64.exe"),
        _ => None,
    }
}

/// Resolves the release binary asset name for the current compile target.
pub fn current_release_target_name() -> Option<&'static str> {
    resolve_release_target_name(std::env::consts::OS, std::env::consts::ARCH)
}
