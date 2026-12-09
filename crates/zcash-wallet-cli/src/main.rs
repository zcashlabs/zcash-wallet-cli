//! Standalone terminal wallet for a Zcash compact-block server.
use anyhow::Result;
use clap::Parser;
use serde_json::{json, Value};
use std::io::{self, Write};
mod receive;
mod update;
mod wallet;

#[derive(Parser)]
#[command(name = "zcash-wallet-cli", version = option_env!("ZCASH_WALLET_RELEASE_VERSION").unwrap_or(env!("CARGO_PKG_VERSION")), about = "Manage a local Zcash wallet", after_help = "Run zcash-wallet-cli with no command in a private terminal to set up or reopen your wallet.")]
struct Cli {
    /// Emit machine-readable JSON.
    #[arg(long, global = true)]
    json: bool,
    /// Confirm a change of endpoint. Payment approval always requires a private terminal.
    #[arg(short = 'y', long, global = true)]
    yes: bool,
    #[command(flatten)]
    wallet: wallet::Wallet,
}

fn print_value(v: &Value, cli: &Cli) -> Result<()> {
    let mut output = io::stdout().lock();
    if cli.json {
        writeln!(output, "{v}")?;
        return Ok(());
    }
    if cli.wallet.print_command(v, &mut output)? {
        return Ok(());
    }
    if let Some(object) = v.as_object() {
        for (key, value) in object {
            if !value.is_null() {
                if let Some(text) = value.as_str() {
                    writeln!(output, "{}: {text}", key.replace('_', " "))?;
                } else {
                    writeln!(output, "{}: {value}", key.replace('_', " "))?;
                }
            }
        }
    } else if let Some(text) = v.as_str() {
        writeln!(output, "{text}")?;
    } else {
        writeln!(output, "{v}")?;
    }
    Ok(())
}

fn main() {
    let cli = Cli::parse();
    match wallet::run(&cli).and_then(|v| print_value(&v, &cli)) {
        Ok(()) => {}
        Err(e) => {
            if e.downcast_ref::<io::Error>()
                .is_some_and(|error| error.kind() == io::ErrorKind::BrokenPipe)
            {
                return;
            }
            if cli.json {
                println!("{}", json!({"error":format!("{e:#}")}));
            } else {
                eprintln!("Error: {e:#}");
            }
            let interrupted = e
                .downcast_ref::<io::Error>()
                .is_some_and(|error| error.kind() == io::ErrorKind::Interrupted);
            std::process::exit(if interrupted { 130 } else { 1 });
        }
    }
}
