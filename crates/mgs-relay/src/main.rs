use std::process::ExitCode;

use mgs_relay::{RelayConfig, serve};
use tracing_subscriber::EnvFilter;

fn print_help() {
    println!(
        "\
mangosteen-blind-relay (mgs-relay) {}

Blind end-to-end encrypted WebSocket relay for Mangosteen mobile & remote runtimes.

USAGE:
  mgs-relay [--help | --version]

ENVIRONMENT VARIABLES:
  RELAY_HOST   Bind address (default: 0.0.0.0)
  RELAY_PORT   Bind TCP port (default: 8787)
  RELAY_TOKEN  Optional shared bearer token restricting relay access
  RUST_LOG     Log filter directive (default: info)",
        env!("CARGO_PKG_VERSION")
    );
}

#[tokio::main]
async fn main() -> ExitCode {
    if let Some(arg) = std::env::args().nth(1) {
        match arg.as_str() {
            "-h" | "--help" => {
                print_help();
                return ExitCode::SUCCESS;
            }
            "-V" | "--version" => {
                println!("mgs-relay {}", env!("CARGO_PKG_VERSION"));
                return ExitCode::SUCCESS;
            }
            other => {
                eprintln!("[mangosteen-blind-relay] unknown argument: {other}");
                eprintln!("Run `mgs-relay --help` for usage.");
                return ExitCode::FAILURE;
            }
        }
    }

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
