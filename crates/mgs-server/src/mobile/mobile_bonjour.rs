//! Best-effort LAN Bonjour (`_mangosteen._tcp.local.`) mDNS publisher using `mdns-sd`.
//!
//! Publishes ONLY non-sensitive discovery metadata (`v=1`, `rid=<8-hex-prefix>`).
//! Silently no-ops in headless/container/restricted environments without mDNS support.
//! Mirrors `src/server/mobile/mobile_bonjour.ts`.

use mdns_sd::{ServiceDaemon, ServiceInfo};
use mgs_crypto::noise::sha256;

const SERVICE_TYPE: &str = "_mangosteen._tcp.local.";

pub struct MobileBonjourHandle {
    daemon: Option<ServiceDaemon>,
    fullname: Option<String>,
}

impl MobileBonjourHandle {
    pub fn noop() -> Self {
        Self {
            daemon: None,
            fullname: None,
        }
    }

    pub fn stop(&mut self) {
        if let Some(daemon) = self.daemon.take() {
            if let Some(fullname) = self.fullname.take() {
                let _ = daemon.unregister(&fullname);
            }
            let _ = daemon.shutdown();
        }
    }
}

impl Drop for MobileBonjourHandle {
    fn drop(&mut self) {
        self.stop();
    }
}

fn system_hostname() -> String {
    std::env::var("HOSTNAME")
        .or_else(|_| std::env::var("COMPUTERNAME"))
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "host".to_string())
}

pub fn start_mobile_bonjour_publisher(
    runtime_id: &str,
    port: u16,
    enabled: bool,
) -> MobileBonjourHandle {
    if !enabled || port == 0 {
        return MobileBonjourHandle::noop();
    }

    let rid_hash_8 = hex::encode(&sha256(runtime_id.as_bytes())[..4]);
    let raw_host = system_hostname();
    let clean_host: String = raw_host
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
        .take(24)
        .collect();
    let host_part = if clean_host.is_empty() {
        "host".to_string()
    } else {
        clean_host
    };
    let service_name = format!("Mangosteen-{host_part}-{}", &rid_hash_8[..4]);
    let host_fqdn = format!("{host_part}.local.");

    let Ok(daemon) = ServiceDaemon::new() else {
        return MobileBonjourHandle::noop();
    };

    let properties = [("v", "1"), ("rid", rid_hash_8.as_str())];
    let info = match ServiceInfo::new(
        SERVICE_TYPE,
        &service_name,
        &host_fqdn,
        "",
        port,
        &properties[..],
    ) {
        Ok(info) => info.enable_addr_auto(),
        Err(_) => {
            let _ = daemon.shutdown();
            return MobileBonjourHandle::noop();
        }
    };

    let fullname = info.get_fullname().to_string();
    if daemon.register(info).is_err() {
        let _ = daemon.shutdown();
        return MobileBonjourHandle::noop();
    }

    MobileBonjourHandle {
        daemon: Some(daemon),
        fullname: Some(fullname),
    }
}
