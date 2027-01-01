//! Pure-Rust model + reasoning effort picker state (with vendor product logo resolution,
//! grouped searchable model catalog, and Antigravity-style effort selection).

use mgs_protocol::task::TaskInteractionMode;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::state::LastModelChoice;
use crate::theme::{ModelVendorId, resolve_model_vendor};

/// A selectable harness/model entry populated from `/api/models`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelPickerOption {
    pub harness: String,
    #[serde(default)]
    pub harness_label: String,
    pub model: String,
    pub display_name: String,
    #[serde(default)]
    pub provider: Option<String>,
    pub supported_efforts: Vec<String>,
    pub default_effort: Option<String>,
}

impl ModelPickerOption {
    /// Resolves the canonical product logo vendor for this model entry.
    #[must_use]
    pub fn vendor(&self) -> ModelVendorId {
        resolve_model_vendor(Some(&self.harness), &self.model, self.provider.as_deref())
    }
}

/// Human-readable Chinese label for a reasoning effort level.
#[must_use]
pub fn effort_label_zh(effort: &str) -> &'static str {
    match effort.trim().to_ascii_lowercase().as_str() {
        "minimal" => "极简",
        "low" => "低",
        "medium" => "中",
        "high" => "高",
        "xhigh" => "极高",
        "max" => "最大",
        "ultra" => "超深度",
        "auto" => "自动",
        _ => "默认",
    }
}

/// Concise Chinese description for a reasoning effort level (matches `src/web/lib/models.ts`).
#[must_use]
pub fn effort_description_zh(effort: &str) -> &'static str {
    match effort.trim().to_ascii_lowercase().as_str() {
        "minimal" => "最快响应",
        "low" => "轻量快速",
        "medium" => "均衡日常",
        "high" => "深度推理",
        "xhigh" => "复杂重构",
        "max" => "极限深度",
        "ultra" => "超长思考",
        "auto" => "模型自适应",
        _ => "跟随模型默认",
    }
}

/// Returns `true` when the reasoning effort represents an elevated/deep thinking tier.
#[must_use]
pub fn is_high_effort(effort: &str) -> bool {
    matches!(
        effort.trim().to_ascii_lowercase().as_str(),
        "high" | "xhigh" | "max" | "ultra"
    )
}

/// Pure-Rust viewmodel for the unified Model + Thinking Depth picker control.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelEffortPickerState {
    pub options: Vec<ModelPickerOption>,
    pub selected: Option<LastModelChoice>,
    pub interaction_mode: TaskInteractionMode,
    pub open: bool,
}

impl Default for ModelEffortPickerState {
    fn default() -> Self {
        Self::new()
    }
}

impl ModelEffortPickerState {
    #[must_use]
    pub fn new() -> Self {
        Self {
            options: Vec::new(),
            selected: None,
            interaction_mode: TaskInteractionMode::Auto,
            open: false,
        }
    }

    /// Loads available models from `DesktopAppController::list_models` JSON response.
    pub fn load_from_json(&mut self, payload: &Value, remembered: Option<&LastModelChoice>) {
        let visibility_harnesses = payload
            .get("modelVisibility")
            .and_then(|v| v.get("harnesses"))
            .and_then(Value::as_object);

        let mut parsed = Vec::new();
        if let Some(harnesses) = payload.get("harnesses").and_then(Value::as_array) {
            for h in harnesses {
                let Some(hid) = h.get("id").and_then(Value::as_str) else {
                    continue;
                };
                let hlabel = h
                    .get("label")
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or(hid)
                    .to_string();
                let is_available = h
                    .get("installed")
                    .or_else(|| h.get("available"))
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                if !is_available {
                    continue;
                }
                let vis_rule = visibility_harnesses.and_then(|m| m.get(hid));
                if vis_rule
                    .and_then(|r| r.get("disabled"))
                    .and_then(Value::as_bool)
                    == Some(true)
                {
                    continue;
                }
                let allowlist: Option<Vec<&str>> = vis_rule
                    .filter(|r| r.get("mode").and_then(Value::as_str) == Some("allowlist"))
                    .and_then(|r| r.get("allowedModels"))
                    .and_then(Value::as_array)
                    .map(|arr| arr.iter().filter_map(Value::as_str).collect());

                let models = h
                    .get("models")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                for m in models {
                    if let Some(id) = m.as_str() {
                        if let Some(ref allowed) = allowlist
                            && !allowed.contains(&id)
                        {
                            continue;
                        }
                        parsed.push(ModelPickerOption {
                            harness: hid.to_string(),
                            harness_label: hlabel.clone(),
                            model: id.to_string(),
                            display_name: id.to_string(),
                            provider: None,
                            supported_efforts: default_efforts_for_model(id),
                            default_effort: Some("medium".to_string()),
                        });
                    } else if let Some(obj) = m.as_object()
                        && let Some(id) = obj.get("id").and_then(Value::as_str)
                    {
                        if let Some(ref allowed) = allowlist
                            && !allowed.contains(&id)
                        {
                            continue;
                        }
                        let display = obj
                            .get("label")
                            .or_else(|| obj.get("name"))
                            .and_then(Value::as_str)
                            .unwrap_or(id)
                            .to_string();
                        let provider = obj
                            .get("provider")
                            .and_then(Value::as_str)
                            .map(ToString::to_string);
                        let efforts: Vec<String> = obj
                            .get("reasoningEfforts")
                            .or_else(|| obj.get("supportedEfforts"))
                            .and_then(Value::as_array)
                            .map(|arr| {
                                arr.iter()
                                    .filter_map(|v| v.as_str().map(ToString::to_string))
                                    .collect()
                            })
                            .filter(|v: &Vec<String>| !v.is_empty())
                            .unwrap_or_else(|| default_efforts_for_model(id));
                        let default_effort = obj
                            .get("defaultEffort")
                            .and_then(Value::as_str)
                            .map(ToString::to_string)
                            .or_else(|| efforts.iter().find(|e| *e == "medium").cloned())
                            .or_else(|| efforts.first().cloned());
                        parsed.push(ModelPickerOption {
                            harness: hid.to_string(),
                            harness_label: hlabel.clone(),
                            model: id.to_string(),
                            display_name: display,
                            provider,
                            supported_efforts: efforts,
                            default_effort,
                        });
                    }
                }
            }
        }
        self.options = parsed;
        if let Some(rem) = remembered {
            self.selected = Some(rem.clone());
        } else if self.selected.is_none()
            && let Some(first) = self.options.first()
        {
            self.selected = Some(LastModelChoice {
                harness: first.harness.clone(),
                model: first.model.clone(),
                reasoning_effort: first.default_effort.clone(),
            });
        }
    }

    pub fn select_option(&mut self, option: &ModelPickerOption) -> LastModelChoice {
        let next_effort = self
            .selected
            .as_ref()
            .and_then(|s| s.reasoning_effort.as_ref())
            .filter(|e| option.supported_efforts.contains(*e))
            .cloned()
            .or_else(|| option.default_effort.clone());
        let choice = LastModelChoice {
            harness: option.harness.clone(),
            model: option.model.clone(),
            reasoning_effort: next_effort,
        };
        self.selected = Some(choice.clone());
        self.open = false;
        choice
    }

    /// Selects an explicit reasoning effort (or `None` to reset to the model's default).
    pub fn select_effort(&mut self, effort: Option<String>) -> Option<LastModelChoice> {
        let selected = self.selected.as_mut()?;
        selected.reasoning_effort = effort;
        Some(selected.clone())
    }

    /// Cycles reasoning effort across the currently selected model's supported efforts.
    pub fn cycle_effort(&mut self) -> Option<LastModelChoice> {
        let selected = self.selected.as_mut()?;
        let efforts = self
            .options
            .iter()
            .find(|o| o.harness == selected.harness && o.model == selected.model)
            .map(|o| o.supported_efforts.clone())
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| default_efforts_for_model(&selected.model));
        if efforts.is_empty() {
            return Some(selected.clone());
        }
        let next_idx = match selected.reasoning_effort.as_deref() {
            Some(cur) => efforts
                .iter()
                .position(|e| e == cur)
                .map(|i| (i + 1) % efforts.len())
                .unwrap_or(0),
            None => 0,
        };
        selected.reasoning_effort = Some(efforts[next_idx].clone());
        Some(selected.clone())
    }

    /// Returns the currently selected `ModelPickerOption`, if present in the catalog.
    #[must_use]
    pub fn selected_option(&self) -> Option<&ModelPickerOption> {
        let sel = self.selected.as_ref()?;
        self.options
            .iter()
            .find(|o| o.harness == sel.harness && o.model == sel.model)
    }

    /// Resolves the product vendor logo for the active model selection.
    #[must_use]
    pub fn selected_vendor(&self) -> ModelVendorId {
        if let Some(opt) = self.selected_option() {
            return opt.vendor();
        }
        match &self.selected {
            Some(sel) => resolve_model_vendor(Some(&sel.harness), &sel.model, None),
            None => ModelVendorId::Generic,
        }
    }

    /// Clean Antigravity-style display label for the active model trigger (product name, not raw `harness / id`).
    #[must_use]
    pub fn selected_display_name(&self) -> String {
        if let Some(opt) = self.selected_option() {
            return opt.display_name.clone();
        }
        match &self.selected {
            Some(choice) => choice.model.clone(),
            None => "自动模型".to_string(),
        }
    }

    /// Supported reasoning effort tiers for the currently selected model.
    #[must_use]
    pub fn selected_supported_efforts(&self) -> Vec<String> {
        if let Some(opt) = self.selected_option() {
            return opt.supported_efforts.clone();
        }
        match &self.selected {
            Some(sel) => default_efforts_for_model(&sel.model),
            None => Vec::new(),
        }
    }

    /// Groups available models by harness, optionally filtered by a case-insensitive query
    /// matching model ID, display name, provider, vendor label, or harness ID.
    #[must_use]
    pub fn grouped_filtered_options(
        &self,
        query: &str,
    ) -> Vec<(String, String, Vec<ModelPickerOption>)> {
        let q = query.trim().to_ascii_lowercase();
        let mut groups: Vec<(String, String, Vec<ModelPickerOption>)> = Vec::new();
        for opt in &self.options {
            if !q.is_empty() {
                let vendor_label = opt.vendor().label().to_ascii_lowercase();
                let hay = format!(
                    "{} {} {} {} {}",
                    opt.model.to_ascii_lowercase(),
                    opt.display_name.to_ascii_lowercase(),
                    opt.harness.to_ascii_lowercase(),
                    opt.provider.as_deref().unwrap_or("").to_ascii_lowercase(),
                    vendor_label
                );
                if !hay.contains(&q) {
                    continue;
                }
            }
            if let Some(group) = groups.iter_mut().find(|(hid, _, _)| hid == &opt.harness) {
                group.2.push(opt.clone());
            } else {
                let label = if opt.harness_label.is_empty() {
                    opt.harness.clone()
                } else {
                    opt.harness_label.clone()
                };
                groups.push((opt.harness.clone(), label, vec![opt.clone()]));
            }
        }
        groups
    }

    /// Returns filtered model options flattened in exact visual group display order
    /// for keyboard Up/Down/Enter navigation.
    #[must_use]
    pub fn flat_filtered_options(&self, query: &str) -> Vec<ModelPickerOption> {
        self.grouped_filtered_options(query)
            .into_iter()
            .flat_map(|(_, _, items)| items)
            .collect()
    }

    /// Toggles between Plan (`TaskInteractionMode::Plan`) and Execute (`TaskInteractionMode::Auto`).
    pub fn toggle_interaction_mode(&mut self) -> TaskInteractionMode {
        self.interaction_mode = match self.interaction_mode {
            TaskInteractionMode::Auto => TaskInteractionMode::Plan,
            TaskInteractionMode::Plan => TaskInteractionMode::Auto,
        };
        self.interaction_mode
    }

    #[must_use]
    pub const fn mode_label(&self) -> &'static str {
        match self.interaction_mode {
            TaskInteractionMode::Auto => "Execute",
            TaskInteractionMode::Plan => "Plan",
        }
    }

    #[must_use]
    pub const fn mode_api_str(&self) -> &'static str {
        match self.interaction_mode {
            TaskInteractionMode::Auto => "auto",
            TaskInteractionMode::Plan => "plan",
        }
    }

    #[must_use]
    pub fn model_button_label(&self) -> String {
        match &self.selected {
            Some(choice) => format!("{} / {}", choice.harness, choice.model),
            None => "Auto Model".to_string(),
        }
    }

    #[must_use]
    pub fn effort_button_label(&self) -> Option<String> {
        self.selected
            .as_ref()
            .and_then(|s| s.reasoning_effort.clone())
    }

    #[must_use]
    pub fn to_target_json(&self) -> Option<Value> {
        let sel = self.selected.as_ref()?;
        let mut obj = json!({
            "harness": sel.harness,
            "model": sel.model,
        });
        if let Some(effort) = &sel.reasoning_effort
            && let Some(map) = obj.as_object_mut()
        {
            map.insert("reasoningEffort".to_string(), Value::String(effort.clone()));
        }
        Some(obj)
    }
}

fn default_efforts_for_model(model: &str) -> Vec<String> {
    let lower = model.to_ascii_lowercase();
    if lower.contains("codex") || lower.contains("o3") || lower.contains("gpt-5") {
        vec![
            "low".to_string(),
            "medium".to_string(),
            "high".to_string(),
            "xhigh".to_string(),
        ]
    } else {
        vec!["low".to_string(), "medium".to_string(), "high".to_string()]
    }
}
