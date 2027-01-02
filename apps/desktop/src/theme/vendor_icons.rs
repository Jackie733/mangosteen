//! AI Model Vendor resolution and full-color SVG product logos.
//!
//! Vendor matching rules mirror `src/web/lib/modelVendor.ts` and SVG path data is
//! adapted from `src/web/components/ui/ModelVendorIcon.tsx` (`@lobehub/icons-static-svg`, MIT).
//! Under `feature = "gui"`, logos are rasterized via GPUI's `Image::from_bytes(ImageFormat::Svg)`
//! at 64×64 oversampled resolution and cached per `(ModelVendorId, is_dark)` for crisp Retina output.

use serde::{Deserialize, Serialize};

/// Canonical model vendor identifier used to display the model's product logo.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ModelVendorId {
    OpenAi,
    Anthropic,
    Google,
    Qwen,
    DeepSeek,
    Zhipu,
    Moonshot,
    MiniMax,
    StepFun,
    Xiaomi,
    Nvidia,
    Meituan,
    Tencent,
    Meta,
    Xai,
    Mistral,
    Cohere,
    Antigravity,
    OpenRouter,
    Generic,
}

impl ModelVendorId {
    /// Human-readable product/vendor display label.
    #[must_use]
    pub const fn label(self) -> &'static str {
        match self {
            Self::OpenAi => "OpenAI",
            Self::Anthropic => "Anthropic",
            Self::Google => "Google",
            Self::Qwen => "Qwen",
            Self::DeepSeek => "DeepSeek",
            Self::Zhipu => "Z.ai / 智谱",
            Self::Moonshot => "Moonshot / Kimi",
            Self::MiniMax => "MiniMax",
            Self::StepFun => "StepFun",
            Self::Xiaomi => "Xiaomi MiMo",
            Self::Nvidia => "NVIDIA",
            Self::Meituan => "Meituan LongCat",
            Self::Tencent => "Tencent Hunyuan",
            Self::Meta => "Meta",
            Self::Xai => "xAI",
            Self::Mistral => "Mistral",
            Self::Cohere => "Cohere",
            Self::Antigravity => "Antigravity",
            Self::OpenRouter => "OpenRouter",
            Self::Generic => "模型",
        }
    }
}

fn bare_model_candidates(model_id: &str) -> Vec<String> {
    let normalized = model_id.trim().to_ascii_lowercase();
    let tail = match normalized.rfind('/') {
        Some(idx) => &normalized[idx + 1..],
        None => normalized.as_str(),
    };
    if tail.is_empty() {
        return Vec::new();
    }
    let parts: Vec<&str> = tail.split('.').collect();
    let mut out = Vec::with_capacity(parts.len());
    for i in 0..parts.len() {
        let joined = parts[i..].join(".");
        if !joined.is_empty() && !out.contains(&joined) {
            out.push(joined);
        }
    }
    out
}

fn has_prefix_boundary(candidate: &str, prefixes: &[&str], allow_digit: bool) -> bool {
    for prefix in prefixes {
        if let Some(rest) = candidate.strip_prefix(prefix) {
            if rest.is_empty() {
                return true;
            }
            let first = rest.as_bytes()[0];
            if matches!(first, b'-' | b'_' | b'.') || (allow_digit && first.is_ascii_digit()) {
                return true;
            }
        }
    }
    false
}

fn match_bare_name(candidate: &str) -> Option<ModelVendorId> {
    if has_prefix_boundary(
        candidate,
        &["gpt", "chatgpt", "codex", "o1", "o3", "o4"],
        false,
    ) {
        return Some(ModelVendorId::OpenAi);
    }
    if has_prefix_boundary(candidate, &["claude"], false) {
        return Some(ModelVendorId::Anthropic);
    }
    if has_prefix_boundary(candidate, &["gemini", "gemma"], true) {
        return Some(ModelVendorId::Google);
    }
    if candidate.starts_with("qwen") {
        return Some(ModelVendorId::Qwen);
    }
    if has_prefix_boundary(candidate, &["deepseek"], false) {
        return Some(ModelVendorId::DeepSeek);
    }
    if has_prefix_boundary(
        candidate,
        &["glm", "chatglm", "zai-glm", "zhipu-glm"],
        false,
    ) {
        return Some(ModelVendorId::Zhipu);
    }
    if has_prefix_boundary(candidate, &["kimi", "moonshot"], false) {
        return Some(ModelVendorId::Moonshot);
    }
    if has_prefix_boundary(candidate, &["minimax"], false) {
        return Some(ModelVendorId::MiniMax);
    }
    if has_prefix_boundary(candidate, &["step"], false) {
        return Some(ModelVendorId::StepFun);
    }
    if has_prefix_boundary(candidate, &["mimo"], false) {
        return Some(ModelVendorId::Xiaomi);
    }
    if has_prefix_boundary(candidate, &["nemotron"], false) {
        return Some(ModelVendorId::Nvidia);
    }
    if has_prefix_boundary(candidate, &["longcat"], false) {
        return Some(ModelVendorId::Meituan);
    }
    if has_prefix_boundary(candidate, &["hunyuan"], false) {
        return Some(ModelVendorId::Tencent);
    }
    if has_prefix_boundary(candidate, &["llama", "codellama"], true) {
        return Some(ModelVendorId::Meta);
    }
    if has_prefix_boundary(candidate, &["grok"], false) {
        return Some(ModelVendorId::Xai);
    }
    if has_prefix_boundary(
        candidate,
        &[
            "mistral",
            "codestral",
            "devstral",
            "magistral",
            "ministral",
            "leanstral",
        ],
        false,
    ) {
        return Some(ModelVendorId::Mistral);
    }
    if has_prefix_boundary(candidate, &["command"], false) {
        return Some(ModelVendorId::Cohere);
    }
    None
}

fn resolve_provider_vendor(provider: &str) -> Option<ModelVendorId> {
    let normalized = provider
        .trim()
        .to_ascii_lowercase()
        .split(':')
        .next()
        .unwrap_or("")
        .to_string();
    match normalized.as_str() {
        "openai" | "openai-codex" => return Some(ModelVendorId::OpenAi),
        "anthropic" | "claude" => return Some(ModelVendorId::Anthropic),
        "google" | "google-vertex" | "google-ai" | "google-cloud" | "vertex" | "vertex-ai" => {
            return Some(ModelVendorId::Google);
        }
        "qwen" | "alibaba" | "alibaba-coding-plan" | "dashscope" | "aliyun" => {
            return Some(ModelVendorId::Qwen);
        }
        "deepseek" => return Some(ModelVendorId::DeepSeek),
        "zai" | "zhipu" | "z-ai" | "bigmodel" | "glm" => return Some(ModelVendorId::Zhipu),
        "moonshot" | "moonshot-ai" | "kimi" => return Some(ModelVendorId::Moonshot),
        "minimax" | "minimax-cn" => return Some(ModelVendorId::MiniMax),
        "stepfun" | "step" => return Some(ModelVendorId::StepFun),
        "xiaomi" | "xiaomi-mimo" | "mimo" => return Some(ModelVendorId::Xiaomi),
        "nvidia" | "nvidia-nim" => return Some(ModelVendorId::Nvidia),
        "meituan" | "longcat" => return Some(ModelVendorId::Meituan),
        "tencent" | "hunyuan" => return Some(ModelVendorId::Tencent),
        "meta" | "llama" => return Some(ModelVendorId::Meta),
        "xai" | "x-ai" | "grok" => return Some(ModelVendorId::Xai),
        "mistral" | "mistral-ai" => return Some(ModelVendorId::Mistral),
        "cohere" => return Some(ModelVendorId::Cohere),
        "antigravity" | "google-antigravity" => return Some(ModelVendorId::Antigravity),
        "openrouter" => return Some(ModelVendorId::OpenRouter),
        _ => {}
    }

    const PREFIXES: &[(&str, ModelVendorId)] = &[
        ("minimax", ModelVendorId::MiniMax),
        ("xiaomi", ModelVendorId::Xiaomi),
        ("moonshot", ModelVendorId::Moonshot),
        ("deepseek", ModelVendorId::DeepSeek),
        ("mistral", ModelVendorId::Mistral),
        ("meta-llama", ModelVendorId::Meta),
        ("zai-org", ModelVendorId::Zhipu),
        ("zhipu", ModelVendorId::Zhipu),
        ("openrouter", ModelVendorId::OpenRouter),
        ("anthropic", ModelVendorId::Anthropic),
        ("cohere", ModelVendorId::Cohere),
        ("nvidia", ModelVendorId::Nvidia),
        ("stepfun", ModelVendorId::StepFun),
        ("meituan", ModelVendorId::Meituan),
        ("tencent", ModelVendorId::Tencent),
        ("google-", ModelVendorId::Google),
        ("alibaba", ModelVendorId::Qwen),
        ("qwen", ModelVendorId::Qwen),
    ];
    for (prefix, vendor) in PREFIXES {
        if normalized.starts_with(prefix) {
            return Some(*vendor);
        }
    }
    None
}

/// Resolves the canonical product vendor for a model using bare model name first, then
/// explicit provider / id prefix, and finally harness fallback (`codex` -> OpenAI, `agy` -> Google).
#[must_use]
pub fn resolve_model_vendor(
    harness_id: Option<&str>,
    model_id: &str,
    provider: Option<&str>,
) -> ModelVendorId {
    let candidates = bare_model_candidates(model_id);
    if candidates.is_empty() {
        return ModelVendorId::Generic;
    }

    for cand in &candidates {
        if let Some(vendor) = match_bare_name(cand) {
            return vendor;
        }
    }

    if let Some(prov) = provider
        && let Some(vendor) = resolve_provider_vendor(prov)
    {
        return vendor;
    }

    let trimmed = model_id.trim().to_ascii_lowercase();
    if let Some(slash) = trimmed.find('/')
        && slash > 0
        && let Some(vendor) = resolve_provider_vendor(&trimmed[..slash])
    {
        return vendor;
    }

    if let Some(hid) = harness_id {
        match hid.trim().to_ascii_lowercase().as_str() {
            "codex" => return ModelVendorId::OpenAi,
            "agy" => return ModelVendorId::Google,
            "claude" | "claude-code" => return ModelVendorId::Anthropic,
            _ => {}
        }
    }

    ModelVendorId::Generic
}

#[cfg(feature = "gui")]
mod gui_logos {
    use std::collections::HashMap;
    use std::sync::{Arc, LazyLock, Mutex};

    use gpui_kit::assets::IconName as LucideIcon;
    use gpui_kit::{AnyElement, Hsla, Image, ImageFormat, IntoElement as _, Styled as _, img, px};
    use mgs_protocol::MutexExt;

    use super::ModelVendorId;

    type VendorLogoCache = HashMap<(ModelVendorId, bool), Arc<Image>>;

    static LOGO_CACHE: LazyLock<Mutex<VendorLogoCache>> =
        LazyLock::new(|| Mutex::new(HashMap::new()));

    fn svg_markup(vendor: ModelVendorId, is_dark: bool) -> Option<String> {
        let ink = if is_dark { "#f4f4f5" } else { "#18181b" };
        let body = match vendor {
            ModelVendorId::OpenAi => format!(
                r##"<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 24 24" fill="{ink}" fill-rule="evenodd"><path d="M9.205 8.658v-2.26c0-.19.072-.333.238-.428l4.543-2.616c.619-.357 1.356-.523 2.117-.523 2.854 0 4.662 2.212 4.662 4.566 0 .167 0 .357-.024.547l-4.71-2.759a.797.797 0 00-.856 0l-5.97 3.473zm10.609 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.473 1.95-1.118a.433.433 0 01.476 0l4.543 2.617c1.309.76 2.189 2.378 2.189 3.948 0 1.808-1.07 3.473-2.76 4.163zM7.802 12.703l-1.95-1.142c-.167-.095-.239-.238-.239-.428V5.899c0-2.545 1.95-4.472 4.591-4.472 1 0 1.927.333 2.712.928L8.23 5.067c-.285.166-.428.404-.428.737v6.898zM12 15.128l-2.795-1.57v-3.33L12 8.658l2.795 1.57v3.33L12 15.128zm1.796 7.23c-1 0-1.927-.332-2.712-.927l4.686-2.712c.285-.166.428-.404.428-.737v-6.898l1.974 1.142c.167.095.238.238.238.428v5.233c0 2.545-1.974 4.472-4.614 4.472zm-5.637-5.303l-4.544-2.617c-1.308-.761-2.188-2.378-2.188-3.948A4.482 4.482 0 014.21 6.327v5.423c0 .333.143.571.428.738l5.947 3.449-1.95 1.118a.432.432 0 01-.476 0zm-.262 3.9c-2.688 0-4.662-2.021-4.662-4.519 0-.19.024-.38.047-.57l4.686 2.71c.286.167.571.167.856 0l5.97-3.448v2.26c0 .19-.07.333-.237.428l-4.543 2.616c-.619.357-1.356.523-2.117.523zm5.899 2.83a5.947 5.947 0 005.827-4.756C22.287 18.339 24 15.84 24 13.296c0-1.665-.713-3.282-1.998-4.448.119-.5.19-.999.19-1.498 0-3.401-2.759-5.947-5.946-5.947-.642 0-1.26.095-1.88.31A5.962 5.962 0 0010.205 0a5.947 5.947 0 00-5.827 4.757C1.713 5.447 0 7.945 0 10.49c0 1.666.713 3.283 1.998 4.448-.119.5-.19 1-.19 1.499 0 3.401 2.759 5.946 5.946 5.946.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.713z"/></svg>"##
            ),
            ModelVendorId::Anthropic => {
                r##"<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 24 24"><path d="M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z" fill="#D97757" fill-rule="nonzero"/></svg>"##.to_string()
            }
            ModelVendorId::Google => {
                r##"<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 24 24"><defs><linearGradient gradientUnits="userSpaceOnUse" id="g0" x1="7" x2="11" y1="15.5" y2="12"><stop stop-color="#08B962"/><stop offset="1" stop-color="#08B962" stop-opacity="0"/></linearGradient><linearGradient gradientUnits="userSpaceOnUse" id="g1" x1="8" x2="11.5" y1="5.5" y2="11"><stop stop-color="#F94543"/><stop offset="1" stop-color="#F94543" stop-opacity="0"/></linearGradient><linearGradient gradientUnits="userSpaceOnUse" id="g2" x1="3.5" x2="17.5" y1="13.5" y2="12"><stop stop-color="#FABC12"/><stop offset=".46" stop-color="#FABC12" stop-opacity="0"/></linearGradient></defs><path d="M20.616 10.835a14.147 14.147 0 01-4.45-3.001 14.111 14.111 0 01-3.678-6.452.503.503 0 00-.975 0 14.134 14.134 0 01-3.679 6.452 14.155 14.155 0 01-4.45 3.001c-.65.28-1.318.505-2.002.678a.502.502 0 000 .975c.684.172 1.35.397 2.002.677a14.147 14.147 0 014.45 3.001 14.112 14.112 0 013.679 6.453.502.502 0 00.975 0c.172-.685.397-1.351.677-2.003a14.145 14.145 0 013.001-4.45 14.113 14.113 0 016.453-3.678.503.503 0 000-.975 13.245 13.245 0 01-2.003-.678z" fill="#3186FF"/><path d="M20.616 10.835a14.147 14.147 0 01-4.45-3.001 14.111 14.111 0 01-3.678-6.452.503.503 0 00-.975 0 14.134 14.134 0 01-3.679 6.452 14.155 14.155 0 01-4.45 3.001c-.65.28-1.318.505-2.002.678a.502.502 0 000 .975c.684.172 1.35.397 2.002.677a14.147 14.147 0 014.45 3.001 14.112 14.112 0 013.679 6.453.502.502 0 00.975 0c.172-.685.397-1.351.677-2.003a14.145 14.145 0 013.001-4.45 14.113 14.113 0 016.453-3.678.503.503 0 000-.975 13.245 13.245 0 01-2.003-.678z" fill="url(#g0)"/><path d="M20.616 10.835a14.147 14.147 0 01-4.45-3.001 14.111 14.111 0 01-3.678-6.452.503.503 0 00-.975 0 14.134 14.134 0 01-3.679 6.452 14.155 14.155 0 01-4.45 3.001c-.65.28-1.318.505-2.002.678a.502.502 0 000 .975c.684.172 1.35.397 2.002.677a14.147 14.147 0 014.45 3.001 14.112 14.112 0 013.679 6.453.502.502 0 00.975 0c.172-.685.397-1.351.677-2.003a14.145 14.145 0 013.001-4.45 14.113 14.113 0 016.453-3.678.503.503 0 000-.975 13.245 13.245 0 01-2.003-.678z" fill="url(#g1)"/><path d="M20.616 10.835a14.147 14.147 0 01-4.45-3.001 14.111 14.111 0 01-3.678-6.452.503.503 0 00-.975 0 14.134 14.134 0 01-3.679 6.452 14.155 14.155 0 01-4.45 3.001c-.65.28-1.318.505-2.002.678a.502.502 0 000 .975c.684.172 1.35.397 2.002.677a14.147 14.147 0 014.45 3.001 14.112 14.112 0 013.679 6.453.502.502 0 00.975 0c.172-.685.397-1.351.677-2.003a14.145 14.145 0 013.001-4.45 14.113 14.113 0 016.453-3.678.503.503 0 000-.975 13.245 13.245 0 01-2.003-.678z" fill="url(#g2)"/></svg>"##.to_string()
            }
            ModelVendorId::Qwen => {
                r##"<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 24 24"><path d="M19.713 2.825h-5.907c0-.251-.066-.503-.196-.728L12.819.728A1.46 1.46 0 0 0 11.559 0h-1.58c-.52 0-1 .275-1.26.728l-2.42 4.19a1.45 1.45 0 0 0 0 1.453l.791 1.37c.26.448.74.727 1.26.727h11.36c.52 0 1-.275 1.26-.728l.79-1.37a1.45 1.45 0 0 0 0-1.451l-.79-1.37a1.46 1.46 0 0 0-1.26-.728zM.195 9.905l2.951 5.115a1.46 1.46 0 0 0-.531.531l-.791 1.37a1.45 1.45 0 0 0 0 1.452l.79 1.37c.26.448.74.727 1.26.727h4.84c.52 0 1-.275 1.26-.728l.79-1.37a1.45 1.45 0 0 0 0-1.451L5.086 7.083a1.46 1.46 0 0 0-1.26-.728h-1.58c-.52 0-1 .276-1.26.728l-.79 1.37a1.45 1.45 0 0 0 0 1.452m15.888 13.367 2.951-5.115c.217.125.469.196.728.196h1.582c.52 0 1-.275 1.26-.728l.79-1.37a1.45 1.45 0 0 0 0-1.451l-2.42-4.191a1.46 1.46 0 0 0-1.259-.728h-1.582c-.52 0-1 .276-1.259.728l-5.678 9.838a1.45 1.45 0 0 0 0 1.452l.79 1.37c.26.448.74.727 1.26.727h1.582c.52 0 1-.275 1.26-.728z" fill="#615CED"/></svg>"##.to_string()
            }
            ModelVendorId::DeepSeek => {
                r##"<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 24 24"><path d="M23.748 4.482c-.254-.124-.364.113-.512.234-.051.039-.094.09-.137.136-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.156-.708-.311-.955-.65-.172-.241-.219-.51-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.093.172.187.129.323-.082.28-.18.552-.266.833-.055.179-.137.217-.329.14a5.526 5.526 0 01-1.736-1.18c-.857-.828-1.631-1.742-2.597-2.458a11.365 11.365 0 00-.689-.471c-.985-.957.13-1.743.388-1.836.27-.098.093-.432-.779-.428-.872.004-1.67.295-2.687.684a3.055 3.055 0 01-.465.137 9.597 9.597 0 00-2.883-.102c-1.885.21-3.39 1.102-4.497 2.623C.082 8.606-.231 10.684.152 12.85c.403 2.284 1.569 4.175 3.36 5.653 1.858 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.133-.284 4.994-1.86.47.234.962.327 1.78.397.63.059 1.236-.03 1.705-.128.735-.156.684-.837.419-.961-2.155-1.004-1.682-.595-2.113-.926 1.096-1.296 2.746-2.642 3.392-7.003.05-.347.007-.565 0-.845-.004-.17.035-.237.23-.256a4.173 4.173 0 001.545-.475c1.396-.763 1.96-2.015 2.093-3.517.02-.23-.004-.467-.247-.588zM11.581 18c-2.089-1.642-3.102-2.183-3.52-2.16-.392.024-.321.471-.235.763.09.288.207.486.371.739.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.167-1.361-.802-2.5-1.86-3.301-3.307-.774-1.393-1.224-2.887-1.298-4.482-.02-.386.093-.522.477-.592a4.696 4.696 0 011.529-.039c2.132.312 3.946 1.265 5.468 2.774.868.86 1.525 1.887 2.202 2.891.72 1.066 1.494 2.082 2.48 2.914.348.292.625.514.891.677-.802.09-2.14.11-3.054-.614zm1-6.44a.306.306 0 01.415-.287.302.302 0 01.2.288.306.306 0 01-.31.307.303.303 0 01-.304-.308zm3.11 1.596c-.2.081-.399.151-.59.16a1.245 1.245 0 01-.798-.254c-.274-.23-.47-.358-.552-.758a1.73 1.73 0 01.016-.588c.07-.327-.008-.537-.239-.727-.187-.156-.426-.199-.688-.199a.559.559 0 01-.254-.078c-.11-.054-.2-.19-.114-.358.028-.054.16-.186.192-.21.356-.202.767-.136 1.146.016.352.144.618.408 1.001.782.391.451.462.576.685.914.176.265.336.537.445.848.067.195-.019.354-.25.452z" fill="#4D6BFE"/></svg>"##.to_string()
            }
            ModelVendorId::Zhipu => {
                r##"<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 24 24"><path d="M11.991 23.503a.24.24 0 00-.244.248.24.24 0 00.244.249.24.24 0 00.245-.249.24.24 0 00-.22-.247l-.025-.001zM9.671 5.365a1.697 1.697 0 011.099 2.132l-.071.172-.016.04-.018.054c-.07.16-.104.32-.104.498-.035.71.47 1.279 1.186 1.314h.366c1.309.053 2.338 1.173 2.286 2.523-.052 1.332-1.152 2.38-2.478 2.327h-.174c-.715.018-1.274.64-1.239 1.368 0 .124.018.23.053.337.209.373.54.658.96.8.75.23 1.517-.125 1.9-.782l.018-.035c.402-.64 1.17-.96 1.92-.711.854.284 1.378 1.226 1.099 2.167a1.661 1.661 0 01-2.077 1.102 1.711 1.711 0 01-.907-.711l-.017-.035c-.2-.323-.463-.58-.851-.711l-.056-.018a1.646 1.646 0 00-1.954.746 1.66 1.66 0 01-1.065.764 1.677 1.677 0 01-1.989-1.279c-.209-.906.332-1.83 1.257-2.043a1.51 1.51 0 01.296-.035h.018c.68-.071 1.151-.622 1.116-1.333a1.307 1.307 0 00-.227-.693 2.515 2.515 0 01-.366-1.403 2.39 2.39 0 01.366-1.208c.14-.195.21-.444.227-.693.018-.71-.506-1.261-1.186-1.332l-.07-.018a1.43 1.43 0 01-.299-.07l-.05-.019a1.7 1.7 0 01-1.047-2.114 1.68 1.68 0 012.094-1.101zm-5.575 10.11c.26-.264.639-.367.994-.27.355.096.633.379.728.74.095.362-.007.748-.267 1.013-.402.41-1.053.41-1.455 0a1.062 1.062 0 010-1.482zm14.845-.294c.359-.09.738.024.992.297.254.274.344.665.237 1.025-.107.36-.396.634-.756.718-.551.128-1.1-.22-1.23-.781a1.05 1.05 0 01.757-1.26zm-.064-4.39c.314.32.49.753.49 1.206 0 .452-.176.886-.49 1.206-.315.32-.74.5-1.185.5-.444 0-.87-.18-1.184-.5a1.727 1.727 0 010-2.412 1.654 1.654 0 012.369 0zm-11.243.163c.364.484.447 1.128.218 1.691a1.665 1.665 0 01-2.188.923c-.855-.36-1.26-1.358-.907-2.228a1.68 1.68 0 011.33-1.038c.593-.08 1.183.169 1.547.652zm11.545-4.221c.368 0 .708.2.892.524.184.324.184.724 0 1.048a1.026 1.026 0 01-.892.524c-.568 0-1.03-.47-1.03-1.048 0-.579.462-1.048 1.03-1.048zm-14.358 0c.368 0 .707.2.891.524.184.324.184.724 0 1.048a1.026 1.026 0 01-.891.524c-.569 0-1.03-.47-1.03-1.048 0-.579.461-1.048 1.03-1.048zm10.031-1.475c.925 0 1.675.764 1.675 1.706s-.75 1.705-1.675 1.705-1.674-.763-1.674-1.705c0-.942.75-1.706 1.674-1.706zm-2.626-.684c.362-.082.653-.356.761-.718a1.062 1.062 0 00-.238-1.028 1.017 1.017 0 00-.996-.294c-.547.14-.881.7-.752 1.257.13.558.675.907 1.225.783zm0 16.876c.359-.087.644-.36.75-.72a1.062 1.062 0 00-.237-1.019 1.018 1.018 0 00-.985-.301 1.037 1.037 0 00-.762.717c-.108.361-.017.754.239 1.028.245.263.606.377.953.305l.043-.01z" fill="#3859FF" fill-rule="nonzero"/></svg>"##.to_string()
            }
            ModelVendorId::Moonshot => format!(
                r##"<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 24 24"><path d="M21.846 0a1.923 1.923 0 110 3.846H20.15a.226.226 0 01-.227-.226V1.923C19.923.861 20.784 0 21.846 0z" fill="#1783FF"/><path d="M11.065 11.199l7.257-7.2c.137-.136.06-.41-.116-.41H14.3a.164.164 0 00-.117.051l-7.82 7.756c-.122.12-.302.013-.302-.179V3.82c0-.127-.083-.23-.185-.23H3.186c-.103 0-.186.103-.186.23V19.77c0 .128.083.23.186.23h2.69c.103 0 .186-.102.186-.23v-3.25c0-.069.025-.135.069-.178l2.424-2.406a.158.158 0 01.205-.023l6.484 4.772a7.677 7.677 0 003.453 1.283c.108.012.2-.095.2-.23v-3.06c0-.117-.07-.212-.164-.227a5.028 5.028 0 01-2.027-.807l-5.613-4.064c-.117-.078-.132-.279-.028-.381z" fill="{ink}"/></svg>"##
            ),
            ModelVendorId::MiniMax => {
                r##"<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 24 24"><defs><linearGradient id="mm" x1="0%" x2="100%" y1="50%" y2="50%"><stop offset="0%" stop-color="#E2167E"/><stop offset="100%" stop-color="#FE603C"/></linearGradient></defs><path d="M16.278 2c1.156 0 2.093.927 2.093 2.07v12.501a.74.74 0 00.744.709.74.74 0 00.743-.709V9.099a2.06 2.06 0 012.071-2.049A2.06 2.06 0 0124 9.1v6.561a.649.649 0 01-.652.645.649.649 0 01-.653-.645V9.1a.762.762 0 00-.766-.758.762.762 0 00-.766.758v7.472a2.037 2.037 0 01-2.048 2.026 2.037 2.037 0 01-2.048-2.026v-12.5a.785.785 0 00-.788-.753.785.785 0 00-.789.752l-.001 15.904A2.037 2.037 0 0113.441 22a2.037 2.037 0 01-2.048-2.026V18.04c0-.356.292-.645.652-.645.36 0 .652.289.652.645v1.934c0 .263.142.506.372.638.23.131.514.131.744 0a.734.734 0 00.372-.638V4.07c0-1.143.937-2.07 2.093-2.07zm-5.674 0c1.156 0 2.093.927 2.093 2.07v11.523a.648.648 0 01-.652.645.648.648 0 01-.652-.645V4.07a.785.785 0 00-.789-.78.785.785 0 00-.789.78v14.013a2.06 2.06 0 01-2.07 2.048 2.06 2.06 0 01-2.071-2.048V9.1a.762.762 0 00-.766-.758.762.762 0 00-.766.758v3.8a2.06 2.06 0 01-2.071 2.049A2.06 2.06 0 010 12.9v-1.378c0-.357.292-.646.652-.646.36 0 .653.29.653.646V12.9c0 .418.343.757.766.757s.766-.339.766-.757V9.099a2.06 2.06 0 012.07-2.048 2.06 2.06 0 012.071 2.048v8.984c0 .419.343.758.767.758.423 0 .766-.339.766-.758V4.07c0-1.143.937-2.07 2.093-2.07z" fill="url(#mm)"/></svg>"##.to_string()
            }
            ModelVendorId::StepFun => {
                r##"<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 24 24"><defs><linearGradient gradientUnits="userSpaceOnUse" id="sf" x1="1.646" x2="18.342" y1="1.916" y2="22.091"><stop stop-color="#01A9FF"/><stop offset="1" stop-color="#0160FF"/></linearGradient></defs><path d="M22.012 0h1.032v.927H24v.968h-.956V3.78h-1.032V1.896h-1.878v-.97h1.878V0zM2.6 12.371V1.87h.969v10.502h-.97zm10.423.66h10.95v.918h-6.208v9.579h-4.742V13.03zM5.629 3.333v12.356H0v4.51h10.386V8L20.859 8l-.003-4.668-15.227.001z" fill="url(#sf)" fill-rule="evenodd"/></svg>"##.to_string()
            }
            ModelVendorId::Xiaomi => format!(
                r##"<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 24 24" fill="{ink}" fill-rule="evenodd"><path d="M.958 15.936a.459.459 0 01.459.44v2.729a.46.46 0 01-.918 0v-2.729a.459.459 0 01.459-.44zm4.814-2.035a.46.46 0 01.553.45v4.754a.458.458 0 11-.918 0V15.48L3.74 17.202a.462.462 0 01-.655.016.462.462 0 01-.065-.082L.628 14.67a.459.459 0 01.658-.637l2.124 2.187 2.127-2.188a.46.46 0 01.235-.13zm2.068.004a.46.46 0 01.458.445v4.755a.46.46 0 01-.458.458.459.459 0 01-.458-.458V14.35a.459.459 0 01.458-.445zm1.973 2.014a.46.46 0 01.46.457v2.729a.46.46 0 01-.784.324.46.46 0 01-.134-.324v-2.729a.46.46 0 01.458-.458zm.002-2.045a.458.458 0 01.328.157l2.127 2.19 2.125-2.19a.459.459 0 01.784.318v4.756a.46.46 0 01-.455.458.46.46 0 01-.458-.458V15.48l-1.667 1.723a.46.46 0 01-.65.008l-.005-.005-2.459-2.537a.46.46 0 01-.008-.667.461.461 0 01.338-.128zm6.797 1.206a.46.46 0 01.53.651A1.966 1.966 0 0019.81 18.4a.462.462 0 01.623.18.46.46 0 01-.181.624 2.863 2.863 0 01-1.38.353l-.142-.004a2.88 2.88 0 01-2.393-4.263.461.461 0 01.274-.21zm.864-.931a2.884 2.884 0 013.915 3.914.46.46 0 01-.402.24l-.057-.004a.458.458 0 01-.164-.055.46.46 0 01-.182-.622 1.967 1.967 0 00-2.669-2.67.459.459 0 11-.441-.803z"/></svg>"##
            ),
            ModelVendorId::Nvidia => {
                r##"<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 24 24"><path d="M10.212 8.976V7.62c.127-.01.256-.017.388-.021 3.596-.117 5.957 3.184 5.957 3.184s-2.548 3.647-5.282 3.647a3.227 3.227 0 01-1.063-.175v-4.109c1.4.174 1.681.812 2.523 2.258l1.873-1.627a4.905 4.905 0 00-3.67-1.846 6.594 6.594 0 00-.729.044m0-4.476v2.025c.13-.01.259-.019.388-.024 5.002-.174 8.261 4.226 8.261 4.226s-3.743 4.69-7.643 4.69c-.338 0-.675-.031-1.007-.092v1.25c.278.038.558.057.838.057 3.629 0 6.253-1.91 8.794-4.169.421.347 2.146 1.193 2.501 1.564-2.416 2.083-8.048 3.763-11.24 3.763-.308 0-.603-.02-.894-.048V19.5H24v-15H10.21zm0 9.756v1.068c-3.356-.616-4.287-4.21-4.287-4.21a7.173 7.173 0 014.287-2.138v1.172h-.005a3.182 3.182 0 00-2.502 1.178s.615 2.276 2.507 2.931m-5.961-3.3c1.436-1.935 3.604-3.148 5.961-3.336V6.523C5.81 6.887 2 10.723 2 10.723s2.158 6.427 8.21 7.015v-1.166C5.77 16 4.25 10.958 4.25 10.958h-.002z" fill="#74B71B" fill-rule="nonzero"/></svg>"##.to_string()
            }
            ModelVendorId::Meituan => format!(
                r##"<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 24 24"><path clip-rule="evenodd" d="M.507 19.883a.507.507 0 01-.489-.642L4.29 3.745a1.013 1.013 0 011.533-.578l5.622 3.687a1.013 1.013 0 001.11 0L18.2 3.165a1.013 1.013 0 011.532.58l4.25 15.497a.506.506 0 01-.49.64H18.07a6.297 6.297 0 001.53-4.115v-.177a6.09 6.09 0 00-1.513-4.017l-.697-3.495a.438.438 0 00-.694-.266L14.07 9.781a.748.748 0 01-.654.121 5.156 5.156 0 00-2.833 0 .746.746 0 01-.653-.121L7.302 7.81a.435.435 0 00-.688.269l-.675 3.652a5.36 5.36 0 00-1.539 3.76v.333c0 1.474.527 2.9 1.488 4.02l.032.038H.507z" fill="#29E154" fill-rule="evenodd"/><path d="M9.213 16.843h1.52v-3.546h-1.29l-.23 3.546zm5.573 0h-1.52v-3.546h1.29l.23 3.546z" fill="{ink}"/></svg>"##
            ),
            ModelVendorId::Tencent => {
                r##"<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 24 24"><circle cx="12" cy="12" fill="#0055E9" r="12"/><path d="M12 0c.518 0 1.028.033 1.528.096A6.188 6.188 0 0112.12 12.28l-.12.001c-2.99 0-5.242 2.179-5.554 5.11-.223 2.086.353 4.412 2.242 6.146C3.672 22.1 0 17.479 0 12 0 5.373 5.373 0 12 0z" fill="#A8DFF5"/><path d="M5.286 5a2.438 2.438 0 01.682 3.38c-3.962 5.966-3.215 10.743 2.648 15.136C3.636 22.056 0 17.452 0 12c0-1.787.39-3.482 1.09-5.006.253-.435.525-.872.817-1.311A2.438 2.438 0 015.286 5z" fill="#0055E9"/><path d="M12.98.04c.272.021.543.053.81.093.583.106 1.117.254 1.538.44 6.638 2.927 8.07 10.052 1.748 15.642a4.125 4.125 0 01-5.822-.358c-1.51-1.706-1.3-4.184.357-5.822.858-.848 3.108-1.223 4.045-2.441 1.257-1.634 2.122-6.009-2.523-7.506L12.98.039z" fill="#00BCFF"/><path d="M13.528.096A6.187 6.187 0 0112 12.281a5.75 5.75 0 00-1.71.255c.147-.905.595-1.784 1.321-2.501.858-.848 3.108-1.223 4.045-2.441 1.27-1.651 2.14-6.104-2.676-7.554.184.014.367.033.548.056z" fill="#ECECEE"/></svg>"##.to_string()
            }
            ModelVendorId::Meta => {
                r##"<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 24 24"><defs><linearGradient id="meta" x1="0%" y1="50%" x2="100%" y2="50%"><stop offset="0%" stop-color="#0064E0"/><stop offset="50%" stop-color="#0082FB"/><stop offset="100%" stop-color="#0064E0"/></linearGradient></defs><path d="M6.897 4C4.95 4.01 3.247 5.258 2.02 7.17 1.2 8.447.598 9.995.274 11.664.097 12.582.007 13.515 0 14.468c0 .57.049 1.123.146 1.652.192 1.01.568 1.85 1.106 2.487C2.01 19.518 3.058 20 4.356 20c1.963 0 3.374-.928 5.884-5.33l1.766-3.13 1.496 2.573c2.51 4.402 3.921 5.33 5.884 5.33 1.298 0 2.346-.482 3.104-1.393.538-.637.914-1.477 1.106-2.487.097-.529.146-1.082.146-1.652-.007-.953-.097-1.886-.274-2.804-.324-1.669-.926-3.217-1.746-4.494C20.495 5.258 18.792 4.01 16.845 4c-1.432 0-2.637.787-3.723 1.944-.4.43-.786.908-1.16 1.416-.374-.508-.76-.986-1.16-1.416C9.716 4.787 8.511 4 6.897 4zm0 2.615c1.715 0 3.046 1.357 5.94 6.246l1.175 1.99c1.227 2.094 2.309 3.042 3.441 3.042 1.132 0 1.836-.717 2.188-1.95.247-.476.368-1.135.368-1.95 0-2.991-.927-5.579-2.277-6.971-.67-.685-1.444-1.075-2.27-1.075-.768 0-1.461.373-2.176 1.12-.439.462-.887 1.064-1.367 1.807l-1.62 2.438c-1.528 2.35-2.454 3.825-2.454 3.825-2.035 3.2-2.739 3.917-3.871 3.917-.826 0-1.53-.717-1.882-1.95-.247-.476-.368-1.135-.368-1.95 0-2.991.927-5.579 2.277-6.971.67-.685 1.444-1.075 2.27-1.075z" fill="url(#meta)"/></svg>"##.to_string()
            }
            ModelVendorId::Xai => format!(
                r##"<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 24 24" fill="{ink}" fill-rule="evenodd"><path d="M6.469 8.776L16.512 23h-4.464L2.005 8.776H6.47zm-.004 7.9l2.233 3.164L6.467 23H2l4.465-6.324zM22 2.582V23h-3.659V7.764L22 2.582zM22 1l-9.952 14.095-2.233-3.163L17.533 1H22z"/></svg>"##
            ),
            ModelVendorId::Mistral => {
                r##"<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 24 24"><path d="M3.428 3.4h3.429v3.428H3.428V3.4zm13.714 0h3.43v3.428h-3.43V3.4z" fill="#FFD800"/><path d="M3.428 6.828h6.857v3.429H3.429V6.828zm10.286 0h6.857v3.429h-6.857V6.828z" fill="#FFAF00"/><path d="M3.428 10.258h17.144v3.428H3.428v-3.428z" fill="#FF8205"/><path d="M3.428 13.686h3.429v3.428H3.428v-3.428zm6.858 0h3.429v3.428h-3.429v-3.428zm6.856 0h3.43v3.428h-3.43v-3.428z" fill="#FA500F"/><path d="M0 17.114h10.286v3.429H0v-3.429zm13.714 0H24v3.429H13.714v-3.429z" fill="#E10500"/></svg>"##.to_string()
            }
            ModelVendorId::Cohere => {
                r##"<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 24 24"><path clip-rule="evenodd" d="M8.128 14.099c.592 0 1.77-.033 3.398-.703 1.897-.781 5.672-2.2 8.395-3.656 1.905-1.018 2.74-2.366 2.74-4.18A4.56 4.56 0 0018.1 1H7.549A6.55 6.55 0 001 7.55c0 3.617 2.745 6.549 7.128 6.549z" fill="#39594D" fill-rule="evenodd"/><path clip-rule="evenodd" d="M9.912 18.61a4.387 4.387 0 012.705-4.052l3.323-1.38c3.361-1.394 7.06 1.076 7.06 4.715a5.104 5.104 0 01-5.105 5.104l-3.597-.001a4.386 4.386 0 01-4.386-4.387z" fill="#D18EE2" fill-rule="evenodd"/><path d="M4.776 14.962A3.775 3.775 0 001 18.738v.489a3.776 3.776 0 007.551 0v-.49a3.775 3.775 0 00-3.775-3.775z" fill="#FF7759"/></svg>"##.to_string()
            }
            ModelVendorId::Antigravity => {
                r##"<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 24 24"><defs><linearGradient id="ag" x1="0%" y1="100%" x2="100%" y2="0%"><stop offset="0%" stop-color="#00B95C"/><stop offset="38%" stop-color="#3186FF"/><stop offset="72%" stop-color="#FC413D"/><stop offset="100%" stop-color="#FBBC04"/></linearGradient></defs><path d="M21.751 22.607c1.34 1.005 3.35.335 1.508-1.508C17.73 15.74 18.904 1 12.037 1 5.17 1 6.342 15.74.815 21.1c-2.01 2.009.167 2.511 1.507 1.506 5.192-3.517 4.857-9.714 9.715-9.714 4.857 0 4.522 6.197 9.714 9.715z" fill="url(#ag)"/></svg>"##.to_string()
            }
            ModelVendorId::OpenRouter => {
                r##"<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 24 24"><path d="M18.654 3.87a5.087 5.087 0 110 10.174L23.7 19.09c.64.641.187 1.737-.72 1.737H8.48a8.479 8.479 0 010-16.958h10.175zM8.479 7.26a5.087 5.087 0 100 10.176 5.087 5.087 0 000-10.175z" fill="#6467F2"/></svg>"##.to_string()
            }
            ModelVendorId::Generic => return None,
        };
        Some(body)
    }

    fn cached_logo_image(vendor: ModelVendorId, is_dark: bool) -> Option<Arc<Image>> {
        let mut cache = LOGO_CACHE.lock_or_recover();
        if let Some(img) = cache.get(&(vendor, is_dark)) {
            return Some(Arc::clone(img));
        }
        let svg = svg_markup(vendor, is_dark)?;
        let image = Arc::new(Image::from_bytes(ImageFormat::Svg, svg.into_bytes()));
        cache.insert((vendor, is_dark), Arc::clone(&image));
        Some(image)
    }

    /// Renders a crisp product logo for the given AI model vendor, falling back to a monochrome
    /// CPU icon for unknown/generic models.
    pub fn model_vendor_icon(
        vendor: ModelVendorId,
        size_px: f32,
        is_dark: bool,
        fallback_color: Hsla,
    ) -> AnyElement {
        if let Some(logo) = cached_logo_image(vendor, is_dark) {
            img(logo)
                .size(px(size_px))
                .flex_shrink_0()
                .into_any_element()
        } else {
            gpui_kit::component::Icon::new(LucideIcon::Cpu)
                .size(px(size_px))
                .text_color(fallback_color)
                .into_any_element()
        }
    }
}

#[cfg(feature = "gui")]
pub use gui_logos::model_vendor_icon;
