use tracing_subscriber::EnvFilter;

#[tokio::main]
async fn main() {
    if std::env::var_os("RUST_LOG").is_some() {
        let _ = tracing_subscriber::fmt()
            .with_env_filter(EnvFilter::from_default_env())
            .with_writer(std::io::stderr)
            .try_init();
    }

    let argv: Vec<String> = std::env::args().skip(1).collect();
    let code = mgs_cli::run_cli(&argv).await;
    std::process::exit(code);
}
