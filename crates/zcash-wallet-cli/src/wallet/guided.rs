//! Interactive first run and the returning wallet's summary.
use super::{create_new, new_password, password, restore, synchronize, Endpoint, Recovery};
use anyhow::{ensure, Context, Result};
use serde_json::Value;
use std::io::{self, Write};
use zcash_wallet_core::{Read, Wallet};

fn answer(prompt: &str) -> Result<String> {
    eprint!("{prompt}");
    io::stderr().flush()?;
    let mut line = String::new();
    ensure!(io::stdin().read_line(&mut line)? != 0, "Setup cancelled");
    Ok(line.trim().to_owned())
}

fn choose(prompt: &str, options: &[&str]) -> Result<usize> {
    eprintln!("{prompt}");
    for (i, option) in options.iter().enumerate() {
        eprintln!("  {}. {option}", i + 1);
    }
    loop {
        if let Ok(n) = answer("Choose a number: ")?.parse::<usize>() {
            if (1..=options.len()).contains(&n) {
                return Ok(n);
            }
        }
        eprintln!("Enter a number from 1 to {}.", options.len());
    }
}

fn ask_endpoint() -> Result<String> {
    if choose(
        "Is your node on this computer or on a server?",
        &["This computer", "A server over SSH"],
    )? == 1
    {
        let url = answer("Wallet server URL [http://127.0.0.1:9067]: ")?;
        return Ok(if url.is_empty() {
            "http://127.0.0.1:9067".to_owned()
        } else {
            url
        });
    }
    let login = answer("SSH login (user@server or config alias): ")?;
    let port = answer("Wallet server port on that server [9067]: ")?;
    let port = if port.is_empty() { "9067" } else { &port };
    Ok(format!("ssh://{login}/{port}"))
}

fn connect(wallet: &Wallet) -> Result<Option<(String, u64)>> {
    wallet.prepare_helper()?;
    let saved = wallet.saved_endpoint()?;
    let mut endpoint = match &saved {
        Some(endpoint) => endpoint.clone(),
        None => ask_endpoint()?,
    };
    loop {
        match wallet.tip(&endpoint) {
            Ok(height) => {
                if saved.as_ref() != Some(&endpoint) {
                    wallet.save_endpoint(&endpoint)?;
                }
                eprintln!("Connected to your node at block {height}.");
                return Ok(Some((endpoint, height)));
            }
            Err(error) => {
                eprintln!("Could not verify the wallet server. Check the wallet port and run zovereign health on the node host.\n{error:#}");
                let options = [
                    "Retry this connection",
                    "Choose another connection",
                    "Exit",
                    "Show the last saved wallet balance",
                ];
                match choose(
                    "How would you like to continue?",
                    if wallet.exists() {
                        &options
                    } else {
                        &options[..3]
                    },
                )? {
                    1 => {}
                    2 => endpoint = ask_endpoint()?,
                    4 => return Ok(None),
                    _ => anyhow::bail!("Connection setup cancelled"),
                }
            }
        }
    }
}

fn address(wallet: &Wallet, password: &str) -> Result<()> {
    let result = wallet.read(Read::Address, password, &mut |_| {})?;
    println!(
        "Your shielded receiving address\n{}",
        result["address"]
            .as_str()
            .context("Missing receiving address")?
    );
    Ok(())
}

fn overview(wallet: &Wallet, tip: Option<u64>, cli: &crate::Cli) -> Result<Value> {
    let password = password()?;
    address(wallet, &password)?;
    let balance = wallet.read(Read::Balance, &password, &mut |_| {})?;
    let scanned = balance["scan"]["fullyScannedHeight"].as_u64();
    let ready = balance["scan"]["scanComplete"].as_bool() == Some(true)
        && scanned.zip(tip).is_some_and(|(height, tip)| height >= tip);
    if let Some(height) = scanned {
        println!("Scanned through block {height}.");
    } else {
        println!("The wallet has yet to finish scanning its first block.");
    }
    if let Some(tip) = tip {
        println!("Your node is at block {tip}.");
    } else {
        println!("Showing the last saved scan. The current node height is unknown.");
    }
    if let Some(amount) = balance["amounts"]["ironwood"]["spendable"].as_str() {
        let zats = amount.parse::<u64>().context("Invalid spendable amount")?;
        let zec = format!("{}.{:08}", zats / 100_000_000, zats % 100_000_000);
        println!(
            "Spendable at last scan: {} ZEC",
            zec.trim_end_matches('0').trim_end_matches('.')
        );
    } else {
        println!("Spendable balance is unavailable until the wallet has scanned.");
    }
    let next = if ready {
        "Next: share the shielded address above to receive ZEC.".to_owned()
    } else {
        format!("Next: run {} to continue scanning.", sync_command(cli))
    };
    Ok(Value::String(next))
}

fn sync_command(cli: &crate::Cli) -> String {
    match &cli.wallet.wallet_dir {
        Some(dir) => format!(
            "zcash-wallet-cli --wallet-dir '{}' sync",
            dir.to_string_lossy().replace('\'', "'\\''")
        ),
        None => "zcash-wallet-cli sync".to_owned(),
    }
}

pub(super) fn run(wallet: &Wallet, cli: &crate::Cli) -> Result<Value> {
    if wallet.exists() {
        let tip = connect(wallet)?.map(|(_, tip)| tip);
        return overview(wallet, tip, cli);
    }

    let choice = choose(
        "Welcome to Zcash Wallet CLI",
        &["Create a wallet", "Restore a wallet"],
    )?;
    let (endpoint, _) = connect(wallet)?.context("Choose a node to set up the wallet")?;
    let birthday = if choice == 2 {
        Recovery {
            node: Endpoint {
                endpoint: Some(endpoint.clone()),
            },
            date: None,
            full_scan: false,
            birthday: None,
        }
        .start(wallet, cli)?
    } else {
        None
    };
    let password = new_password()?;
    let profile = if choice == 1 {
        create_new(wallet, &endpoint, &password)?
    } else {
        restore(wallet, &endpoint, birthday, None, &password)?
    };
    eprintln!("Wallet saved. You can reopen it by running the same command.");
    if let Some(height) = profile["birthday"].as_u64() {
        eprintln!("Keep the wallet birthday (block {height}) with your backup.");
    }
    address(wallet, &password)?;
    eprintln!("Scanning for payments. Your balance may be incomplete until sync finishes.");
    let result = synchronize(wallet, None, &password, cli).with_context(|| {
        format!(
            "Your wallet is saved. Check the node connection and run {} to resume",
            sync_command(cli)
        )
    })?;
    if result["balance"]["scan"]["fullyScannedHeight"].is_null() {
        return Ok(Value::String(format!("Reached the current sync target. Spendable balance is unavailable until the first block is scanned. Run {} after the next block.", sync_command(cli))));
    }
    super::sync_complete(&result)
}
