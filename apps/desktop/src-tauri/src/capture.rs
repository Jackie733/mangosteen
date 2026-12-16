use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde::Serialize;
#[cfg(not(target_os = "windows"))]
use std::fs;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::AppHandle;
#[cfg(not(target_os = "windows"))]
use uuid::Uuid;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenshotResult {
    pub cancelled: bool,
    pub file_name: Option<String>,
    pub mime_type: Option<String>,
    pub base64: Option<String>,
    pub byte_size: Option<usize>,
}

impl ScreenshotResult {
    pub fn cancelled() -> Self {
        Self {
            cancelled: true,
            file_name: None,
            mime_type: None,
            base64: None,
            byte_size: None,
        }
    }

    pub fn from_png_bytes(bytes: Vec<u8>) -> Self {
        let ts = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let byte_size = bytes.len();
        Self {
            cancelled: false,
            file_name: Some(format!("screenshot-{ts}.png")),
            mime_type: Some("image/png".to_string()),
            base64: Some(BASE64.encode(&bytes)),
            byte_size: Some(byte_size),
        }
    }
}

pub fn encode_rgba_to_png(width: u32, height: u32, rgba: &[u8]) -> Result<Vec<u8>, String> {
    if width == 0 || height == 0 {
        return Err("截图尺寸无效".to_string());
    }
    let expected = (width as usize)
        .checked_mul(height as usize)
        .and_then(|px| px.checked_mul(4))
        .ok_or_else(|| "截图尺寸溢出".to_string())?;
    if rgba.len() < expected {
        return Err("截图 RGBA 缓冲区不完整".to_string());
    }
    let mut out = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut out, width, height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder
            .write_header()
            .map_err(|e| format!("编码 PNG 头失败: {e}"))?;
        writer
            .write_image_data(&rgba[..expected])
            .map_err(|e| format!("编码 PNG 数据失败: {e}"))?;
    }
    Ok(out)
}

#[cfg(target_os = "macos")]
#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGPreflightScreenCaptureAccess() -> bool;
    fn CGRequestScreenCaptureAccess() -> bool;
}

#[cfg(target_os = "macos")]
pub async fn capture_region_screenshot(_app: &AppHandle) -> Result<ScreenshotResult, String> {
    // SAFETY: CoreGraphics screen capture permission checks take no arguments and are thread-safe.
    let has_permission = unsafe { CGPreflightScreenCaptureAccess() };
    if !has_permission {
        // Trigger macOS to register Mangosteen under Screen Recording settings and prompt the user.
        let _ = unsafe { CGRequestScreenCaptureAccess() };
        let _ = std::process::Command::new("open")
            .arg("x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture")
            .spawn();
        return Err(
            "未授予 macOS「屏幕录制」权限：已在系统设置中为你打开授权页，勾选 Mangosteen 并重启应用即可使用区域截屏"
                .to_string(),
        );
    }

    let tmp_path = std::env::temp_dir().join(format!("mgs-shot-{}.png", Uuid::new_v4()));
    let path_clone = tmp_path.clone();
    let status = tokio::task::spawn_blocking(move || {
        std::process::Command::new("/usr/sbin/screencapture")
            .args(["-i", "-x"])
            .arg(&path_clone)
            .status()
    })
    .await
    .map_err(|e| format!("截屏任务异常: {e}"))?
    .map_err(|e| format!("启动系统截屏失败: {e}"))?;

    if !status.success() || !tmp_path.exists() {
        let _ = fs::remove_file(&tmp_path);
        return Ok(ScreenshotResult::cancelled());
    }
    let bytes = fs::read(&tmp_path).map_err(|e| format!("读取截图文件失败: {e}"))?;
    let _ = fs::remove_file(&tmp_path);
    if bytes.is_empty() {
        return Ok(ScreenshotResult::cancelled());
    }
    Ok(ScreenshotResult::from_png_bytes(bytes))
}

pub fn hash_rgba_image(width: u32, height: u32, rgba: &[u8]) -> u64 {
    // 64-bit FNV-1a over full image dimensions + every RGBA byte so any pixel change is detected.
    let mut hash: u64 = 0xcbf29ce484222325;
    for b in width.to_le_bytes().into_iter().chain(height.to_le_bytes()) {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    for &b in rgba {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

#[cfg(target_os = "windows")]
#[link(name = "user32")]
extern "system" {
    fn GetClipboardSequenceNumber() -> u32;
}

#[cfg(target_os = "windows")]
fn clipboard_sequence_number() -> u32 {
    // SAFETY: Win32 GetClipboardSequenceNumber takes no parameters and is thread-safe.
    unsafe { GetClipboardSequenceNumber() }
}

#[cfg(target_os = "windows")]
pub async fn capture_region_screenshot(app: &AppHandle) -> Result<ScreenshotResult, String> {
    use std::time::{Duration, Instant};
    use tauri_plugin_clipboard_manager::ClipboardExt;

    let initial_seq = clipboard_sequence_number();
    let initial_hash = app
        .clipboard()
        .read_image()
        .ok()
        .map(|img| hash_rgba_image(img.width(), img.height(), img.rgba()));

    std::process::Command::new("explorer.exe")
        .arg("ms-screenclip:")
        .spawn()
        .map_err(|e| format!("唤起 Windows 截屏工具失败: {e}"))?;

    let deadline = Instant::now() + Duration::from_secs(30);
    while Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(200)).await;
        let current_seq = clipboard_sequence_number();
        let seq_changed = current_seq != 0 && current_seq != initial_seq;
        if let Ok(img) = app.clipboard().read_image() {
            if img.width() > 0 && img.height() > 0 {
                let current_hash = hash_rgba_image(img.width(), img.height(), img.rgba());
                if seq_changed || Some(current_hash) != initial_hash {
                    let png_bytes = encode_rgba_to_png(img.width(), img.height(), img.rgba())?;
                    return Ok(ScreenshotResult::from_png_bytes(png_bytes));
                }
            }
        }
    }
    Ok(ScreenshotResult::cancelled())
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub async fn capture_region_screenshot(_app: &AppHandle) -> Result<ScreenshotResult, String> {
    let tmp_path = std::env::temp_dir().join(format!("mgs-shot-{}.png", Uuid::new_v4()));
    let path_clone = tmp_path.clone();
    let result = tokio::task::spawn_blocking(move || {
        // Try common Linux interactive screenshot tools in order.
        if let Ok(status) = std::process::Command::new("gnome-screenshot")
            .args(["-a", "-f"])
            .arg(&path_clone)
            .status()
        {
            return Ok(status.success());
        }
        if let Ok(status) = std::process::Command::new("spectacle")
            .args(["-r", "-b", "-n", "-o"])
            .arg(&path_clone)
            .status()
        {
            return Ok(status.success());
        }
        Err("当前系统未检测到可用的交互式截屏工具（如 gnome-screenshot / spectacle）".to_string())
    })
    .await
    .map_err(|e| format!("截屏任务异常: {e}"))??;

    if !result || !tmp_path.exists() {
        let _ = fs::remove_file(&tmp_path);
        return Ok(ScreenshotResult::cancelled());
    }
    let bytes = fs::read(&tmp_path).map_err(|e| format!("读取截图文件失败: {e}"))?;
    let _ = fs::remove_file(&tmp_path);
    if bytes.is_empty() {
        return Ok(ScreenshotResult::cancelled());
    }
    Ok(ScreenshotResult::from_png_bytes(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_rgba_pixels_into_valid_png_signature() {
        let rgba = vec![
            255, 0, 0, 255, 0, 255, 0, 255, // row 0
            0, 0, 255, 255, 255, 255, 255, 255, // row 1
        ];
        let png_bytes = encode_rgba_to_png(2, 2, &rgba).unwrap();
        assert!(png_bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]));

        let shot = ScreenshotResult::from_png_bytes(png_bytes);
        assert!(!shot.cancelled);
        assert_eq!(shot.mime_type.as_deref(), Some("image/png"));
        assert!(shot.base64.as_deref().unwrap_or("").len() > 16);
    }

    #[test]
    fn rejects_empty_or_short_rgba_buffers() {
        assert!(encode_rgba_to_png(0, 10, &[]).is_err());
        assert!(encode_rgba_to_png(4, 4, &[0u8; 8]).is_err());
    }

    #[test]
    fn detects_single_middle_pixel_change_in_rgba_hash() {
        let a = vec![10u8; 400];
        let mut b = a.clone();
        b[200] = 11;
        assert_ne!(hash_rgba_image(10, 10, &a), hash_rgba_image(10, 10, &b));
    }
}
