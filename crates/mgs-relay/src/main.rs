use std::process::ExitCode;

use mgs_relay::{RelayConfig, serve};
use tracing_subscriber::EnvFilter;

#[tokio::main]
async fn main() -> ExitCode {
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    tracing_subscriber::fmt().with_env_filter(filter).init();

    let config = match RelayConfig::from_env() {
        Ok(cfg) => cfg,
        Err(err) => {
            eprintln!("[mangosteen-blind-relay] configuration error: {err}");
            return ExitCode::FAILURE;
        }
    };

    if let Err(err) = serve(config).await {
        eprintln!("[mangosteen-blind-relay] fatal error: {err}");
        return ExitCode::FAILURE;
    }

    ExitCode::SUCCESS
}
