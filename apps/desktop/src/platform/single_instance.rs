//! Cross-platform single-instance lock + authenticated local IPC deep-link forwarder.
//!
//! When a second Mangosteen desktop instance is launched (e.g. via a `mangosteen://open?...`
//! URL handler or dock/shortcut click), it detects the running primary instance, forwards its
//! `argv` / deep links over a Unix domain socket (when path length fits) or `127.0.0.1` loopback
//! socket authenticated by a per-instance `0o600` token, and exits cleanly while the primary
//! instance focuses its window and routes the deep link.

use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

const ENDPOINT_FILE_NAME: &str = "single-instance.json";
#[cfg(unix)]
const UNIX_SOCKET_NAME: &str = "single-instance.sock";
#[cfg(unix)]
const MAX_UNIX_SOCKET_PATH_BYTES: usize = 96;
const ACK_LINE: &str = "OK";

/// Activation payload forwarded from a secondary launch into the running primary instance.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SingleInstanceActivation {
    pub argv: Vec<String>,
    pub deeplinks: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
}

/// Outcome of attempting to acquire the desktop single-instance lock.
pub enum SingleInstanceOutcome {
    /// This process is the primary instance. Keep `guard` alive for the app lifetime and read
    /// forwarded secondary-launch activations from `activations`.
    Primary {
        guard: SingleInstanceGuard,
        activations: mpsc::UnboundedReceiver<SingleInstanceActivation>,
    },
    /// An existing primary instance was running, accepted the activation/deep-link payload,
    /// and acknowledged receipt. The caller should exit without opening a second window.
    ForwardedToExisting,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InstanceEndpointRecord {
    instance_id: String,
    pid: u32,
    transport: String,
    endpoint: String,
    token: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireActivationRequest {
    token: String,
    argv: Vec<String>,
    cwd: Option<String>,
}

/// Extracts all `mangosteen://` deep-link arguments from a process argument list.
#[must_use]
pub fn extract_deeplinks_from_argv(argv: &[String]) -> Vec<String> {
    argv.iter()
        .map(|s| s.trim())
        .filter(|s| s.starts_with("mangosteen://"))
        .map(ToString::to_string)
        .collect()
}

/// Guard owning the active single-instance IPC listener and lock/endpoint files.
/// Dropping this guard stops the accept loop and removes only its own endpoint files.
pub struct SingleInstanceGuard {
    endpoint_file: PathBuf,
    unix_socket_path: Option<PathBuf>,
    instance_id: String,
    cancel: CancellationToken,
}

impl SingleInstanceGuard {
    #[must_use]
    pub fn instance_id(&self) -> &str {
        &self.instance_id
    }

    #[must_use]
    pub fn endpoint_file(&self) -> &Path {
        &self.endpoint_file
    }

    /// Explicitly shuts down the IPC listener and releases the single-instance lock.
    pub fn release(&self) {
        self.cancel.cancel();
        cleanup_owned_files(
            &self.endpoint_file,
            self.unix_socket_path.as_deref(),
            &self.instance_id,
        );
    }
}

impl Drop for SingleInstanceGuard {
    fn drop(&mut self) {
        self.release();
    }
}

fn cleanup_owned_files(endpoint_file: &Path, unix_socket_path: Option<&Path>, instance_id: &str) {
    let owned = fs::read_to_string(endpoint_file)
        .ok()
        .and_then(|raw| serde_json::from_str::<InstanceEndpointRecord>(&raw).ok())
        .is_some_and(|rec| rec.instance_id == instance_id);
    if owned {
        let _ = fs::remove_file(endpoint_file);
        if let Some(sock) = unix_socket_path {
            let _ = fs::remove_file(sock);
        }
    }
}

fn write_endpoint_file(path: &Path, record: &InstanceEndpointRecord) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建单实例锁目录失败: {e}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
        }
    }
    let tmp = path.with_extension(format!("tmp-{}", Uuid::new_v4().simple()));
    let json = serde_json::to_string_pretty(record)
        .map_err(|e| format!("序列化单实例端点信息失败: {e}"))?;
    fs::write(&tmp, format!("{json}\n")).map_err(|e| format!("写入单实例端点文件失败: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("原子更新单实例端点文件失败: {e}")
    })
}

async fn try_forward_to_existing(
    record: &InstanceEndpointRecord,
    argv: &[String],
    cwd: Option<&str>,
) -> bool {
    let payload = WireActivationRequest {
        token: record.token.clone(),
        argv: argv.to_vec(),
        cwd: cwd.map(ToString::to_string),
    };
    let Ok(mut encoded) = serde_json::to_string(&payload) else {
        return false;
    };
    encoded.push('\n');

    let timeout_dur = Duration::from_secs(2);
    match record.transport.as_str() {
        #[cfg(unix)]
        "unix" => {
            let fut = async {
                let mut stream = tokio::net::UnixStream::connect(&record.endpoint)
                    .await
                    .ok()?;
                stream.write_all(encoded.as_bytes()).await.ok()?;
                stream.flush().await.ok()?;
                let mut reader = BufReader::new(stream);
                let mut line = String::new();
                reader.read_line(&mut line).await.ok()?;
                Some(line.trim() == ACK_LINE)
            };
            tokio::time::timeout(timeout_dur, fut)
                .await
                .ok()
                .flatten()
                .unwrap_or(false)
        }
        "tcp" => {
            let fut = async {
                let mut stream = tokio::net::TcpStream::connect(&record.endpoint)
                    .await
                    .ok()?;
                stream.write_all(encoded.as_bytes()).await.ok()?;
                stream.flush().await.ok()?;
                let mut reader = BufReader::new(stream);
                let mut line = String::new();
                reader.read_line(&mut line).await.ok()?;
                Some(line.trim() == ACK_LINE)
            };
            tokio::time::timeout(timeout_dur, fut)
                .await
                .ok()
                .flatten()
                .unwrap_or(false)
        }
        _ => false,
    }
}

async fn handle_wire_connection<S>(
    stream: S,
    expected_token: &str,
    tx: &mpsc::UnboundedSender<SingleInstanceActivation>,
) where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    let Ok(Ok(read)) =
        tokio::time::timeout(Duration::from_secs(2), reader.read_line(&mut line)).await
    else {
        return;
    };
    if read == 0 || line.len() > 64 * 1024 {
        return;
    }
    let Ok(req) = serde_json::from_str::<WireActivationRequest>(line.trim()) else {
        return;
    };
    if req.token != expected_token {
        return;
    }
    let deeplinks = extract_deeplinks_from_argv(&req.argv);
    let _ = tx.send(SingleInstanceActivation {
        argv: req.argv,
        deeplinks,
        cwd: req.cwd,
    });
    let mut inner = reader.into_inner();
    let _ = inner.write_all(format!("{ACK_LINE}\n").as_bytes()).await;
    let _ = inner.flush().await;
}

/// Acquires the single-instance lock under `lock_dir` or forwards `argv` (including any
/// `mangosteen://` deep links) to the already-running primary instance.
pub async fn acquire_or_forward(
    lock_dir: &Path,
    argv: Vec<String>,
    cwd: Option<String>,
) -> Result<SingleInstanceOutcome, String> {
    fs::create_dir_all(lock_dir).map_err(|e| format!("创建单实例目录失败: {e}"))?;
    let endpoint_file = lock_dir.join(ENDPOINT_FILE_NAME);

    // 1. Check if a live primary instance is already listening.
    if let Ok(raw) = fs::read_to_string(&endpoint_file)
        && let Ok(existing) = serde_json::from_str::<InstanceEndpointRecord>(&raw)
    {
        if try_forward_to_existing(&existing, &argv, cwd.as_deref()).await {
            return Ok(SingleInstanceOutcome::ForwardedToExisting);
        }
        // Stale endpoint from a crashed previous instance — remove stale socket/file.
        if existing.transport == "unix" {
            let _ = fs::remove_file(&existing.endpoint);
        }
        let _ = fs::remove_file(&endpoint_file);
    }

    // 2. Claim primary ownership by binding a local Unix socket (when path fits) or loopback TCP.
    let instance_id = Uuid::new_v4().to_string();
    let token = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let (tx, rx) = mpsc::unbounded_channel::<SingleInstanceActivation>();
    let cancel = CancellationToken::new();

    #[cfg(unix)]
    {
        let sock_path = lock_dir.join(UNIX_SOCKET_NAME);
        let sock_str = sock_path.to_string_lossy().to_string();
        if sock_str.len() < MAX_UNIX_SOCKET_PATH_BYTES {
            let _ = fs::remove_file(&sock_path);
            if let Ok(listener) = tokio::net::UnixListener::bind(&sock_path) {
                {
                    use std::os::unix::fs::PermissionsExt;
                    let _ = fs::set_permissions(&sock_path, fs::Permissions::from_mode(0o600));
                }
                let record = InstanceEndpointRecord {
                    instance_id: instance_id.clone(),
                    pid: std::process::id(),
                    transport: "unix".to_string(),
                    endpoint: sock_str,
                    token: token.clone(),
                };
                write_endpoint_file(&endpoint_file, &record)?;

                let cancel_bg = cancel.clone();
                tokio::spawn(async move {
                    loop {
                        tokio::select! {
                            _ = cancel_bg.cancelled() => break,
                            accepted = listener.accept() => {
                                if let Ok((stream, _)) = accepted {
                                    handle_wire_connection(stream, &token, &tx).await;
                                } else {
                                    break;
                                }
                            }
                        }
                    }
                });

                return Ok(SingleInstanceOutcome::Primary {
                    guard: SingleInstanceGuard {
                        endpoint_file,
                        unix_socket_path: Some(sock_path),
                        instance_id,
                        cancel,
                    },
                    activations: rx,
                });
            }
        }
    }

    // Fallback (Windows or deeply-nested Unix temp directories): authenticated 127.0.0.1 TCP.
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| format!("绑定本地单实例监听端口失败: {e}"))?;
    let addr = listener
        .local_addr()
        .map_err(|e| format!("读取本地单实例监听地址失败: {e}"))?;

    let record = InstanceEndpointRecord {
        instance_id: instance_id.clone(),
        pid: std::process::id(),
        transport: "tcp".to_string(),
        endpoint: addr.to_string(),
        token: token.clone(),
    };
    write_endpoint_file(&endpoint_file, &record)?;

    let cancel_bg = cancel.clone();
    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = cancel_bg.cancelled() => break,
                accepted = listener.accept() => {
                    if let Ok((stream, _)) = accepted {
                        handle_wire_connection(stream, &token, &tx).await;
                    } else {
                        break;
                    }
                }
            }
        }
    });

    Ok(SingleInstanceOutcome::Primary {
        guard: SingleInstanceGuard {
            endpoint_file,
            unix_socket_path: None,
            instance_id,
            cancel,
        },
        activations: rx,
    })
}
