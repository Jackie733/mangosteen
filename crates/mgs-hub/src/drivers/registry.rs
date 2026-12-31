//! Protocol-native run driver registry: Codex App-Server -> AGY ACP -> Custom ACP.
//!
//! Mirrors `src/hub/drivers/registry.ts`.

use std::sync::Arc;

use mgs_protocol::{DriverCapabilities, MangosteenError, MangosteenErrorCode, MangosteenResult};

use crate::drivers::acp_driver::{create_acp_driver, create_custom_acp_driver};
use crate::drivers::acp_profiles::agy_acp_profile;
use crate::drivers::codex_driver::codex_app_server_driver;
use crate::drivers::types::{DriverResolveContext, DriverSpawn, HarnessRunDriver};

pub struct RunDriverPlan {
    pub driver: Arc<dyn HarnessRunDriver>,
    pub spawn: DriverSpawn,
    pub capabilities: DriverCapabilities,
}

/// Protocol-native default driver order: Codex App-Server -> AGY ACP -> Custom ACP.
pub fn default_run_drivers() -> Vec<Arc<dyn HarnessRunDriver>> {
    vec![
        codex_app_server_driver(),
        create_acp_driver(agy_acp_profile()),
        create_custom_acp_driver(),
    ]
}

#[derive(Clone)]
pub struct RunDriverRegistry {
    drivers: Vec<Arc<dyn HarnessRunDriver>>,
}

impl Default for RunDriverRegistry {
    fn default() -> Self {
        Self::new(default_run_drivers())
    }
}

impl RunDriverRegistry {
    pub fn new(drivers: Vec<Arc<dyn HarnessRunDriver>>) -> Self {
        Self { drivers }
    }

    pub fn driver_for(&self, ctx: &DriverResolveContext) -> Option<Arc<dyn HarnessRunDriver>> {
        self.drivers
            .iter()
            .find(|driver| driver.can_handle(ctx))
            .cloned()
    }

    /// Discovery must not build spawn commands or start a process.
    pub fn capabilities_for(&self, ctx: &DriverResolveContext) -> Option<DriverCapabilities> {
        self.driver_for(ctx).map(|driver| driver.capabilities(ctx))
    }

    pub fn resolve(&self, ctx: &DriverResolveContext) -> MangosteenResult<RunDriverPlan> {
        for driver in &self.drivers {
            if driver.can_handle(ctx) {
                return Ok(RunDriverPlan {
                    spawn: driver.resolve_spawn(ctx)?,
                    capabilities: driver.capabilities(ctx),
                    driver: Arc::clone(driver),
                });
            }
        }
        Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            format!("未找到可处理 {} 的运行驱动", ctx.target.harness.as_str()),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    use mgs_protocol::{AgentAction, HarnessId, ModelTarget, SteerMode};

    use crate::drivers::types::{CustomAcpAgentConfig, RunDriverId};

    #[test]
    fn default_registry_resolves_codex_agy_and_custom_acp() {
        let registry = RunDriverRegistry::default();

        let codex_ctx = DriverResolveContext {
            target: ModelTarget {
                harness: HarnessId::Codex,
                model: "gpt-5".to_string(),
                reasoning_effort: None,
            },
            action: AgentAction::Turn,
            target_harness_info: None,
            resumed_session_id: None,
            extra_dirs: Vec::new(),
            custom_acp_lookup: None,
        };
        let codex_plan = registry.resolve(&codex_ctx).unwrap();
        assert_eq!(codex_plan.driver.id(), RunDriverId::CodexAppServer);

        let agy_ctx = DriverResolveContext {
            target: ModelTarget {
                harness: HarnessId::Agy,
                model: "gemini-4-neon".to_string(),
                reasoning_effort: None,
            },
            action: AgentAction::Turn,
            target_harness_info: None,
            resumed_session_id: None,
            extra_dirs: Vec::new(),
            custom_acp_lookup: None,
        };
        let agy_plan = registry.resolve(&agy_ctx).unwrap();
        assert_eq!(agy_plan.driver.id(), RunDriverId::Acp);
        assert_eq!(agy_plan.spawn.command, "agy");
        assert_eq!(agy_plan.spawn.args, vec!["acp"]);
        assert_eq!(
            agy_plan.capabilities.steer_mode,
            SteerMode::CancelAndContinue
        );

        let mut env = BTreeMap::new();
        env.insert("DEMO_KEY".to_string(), "secret".to_string());
        let custom_ctx = DriverResolveContext {
            target: ModelTarget {
                harness: HarnessId::Acp,
                model: "demo-acp/custom-pro".to_string(),
                reasoning_effort: None,
            },
            action: AgentAction::Turn,
            target_harness_info: None,
            resumed_session_id: Some("sess-42".to_string()),
            extra_dirs: Vec::new(),
            custom_acp_lookup: Some(Arc::new(move |id| {
                (id == "demo-acp").then(|| CustomAcpAgentConfig {
                    id: "demo-acp".to_string(),
                    name: "Demo ACP".to_string(),
                    command: "/usr/bin/demo-acp".to_string(),
                    args: Some(vec!["--stdio".to_string()]),
                    env: Some(env.clone()),
                    models: Some(vec!["custom-pro".to_string()]),
                    default_model: Some("custom-pro".to_string()),
                    supported_efforts: None,
                    default_effort: None,
                    model_efforts: None,
                    warm_pool: None,
                    enabled: Some(true),
                })
            })),
        };
        let custom_caps = registry.capabilities_for(&custom_ctx).unwrap();
        assert!(custom_caps.native_resume);
        let custom_plan = registry.resolve(&custom_ctx).unwrap();
        assert_eq!(custom_plan.driver.id(), RunDriverId::Acp);
        assert_eq!(custom_plan.spawn.command, "/usr/bin/demo-acp");
        assert_eq!(custom_plan.spawn.args, vec!["--stdio"]);
        assert!(
            custom_plan
                .spawn
                .display_command
                .ends_with("--resume sess-42")
        );
        assert_eq!(
            custom_plan
                .spawn
                .env
                .as_ref()
                .and_then(|e| e.get("DEMO_KEY"))
                .map(String::as_str),
            Some("secret")
        );
    }
}
