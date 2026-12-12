mod approval;
mod guided;
mod private_input;
mod sync_progress;

use private_input::hidden;

use anyhow::{ensure, Context, Result};
use clap::{Args, Subcommand};
use serde_json::Value;
use std::{
    env,
    fs::OpenOptions,
    io::{BufRead, BufReader, IsTerminal, Write},
    path::PathBuf,
};
use zcash_wallet_core::{
    new_phrase, read_backup, recovery_phrase, Payment, Read, Recovery as PaymentRecovery, Source,
};
use zeroize::Zeroizing;

#[derive(Args)]
pub(super) struct Wallet {
    /// Private profile directory (default: XDG_DATA_HOME/zovereign/wallet).
    #[arg(long, global = true)]
    wallet_dir: Option<PathBuf>,
    #[command(subcommand)]
    command: Option<Action>,
}

#[derive(Args)]
struct Endpoint {
    /// Wallet server URL. Plaintext is allowed only on numeric loopback.
    #[arg(long)]
    endpoint: Option<String>,
}

#[derive(Args)]
struct Recovery {
    #[command(flatten)]
    node: Endpoint,
    /// Start at or before the first transaction belonging to the account.
    #[arg(long, conflicts_with_all = ["full_scan", "date"])]
    birthday: Option<u32>,
    /// Approximate UTC creation date (YYYY-MM-DD).
    #[arg(long, conflicts_with = "full_scan")]
    date: Option<String>,
    /// Recover all supported shielded history.
    #[arg(long)]
    full_scan: bool,
}

#[derive(Subcommand)]
enum Action {
    /// Install the latest signed CLI and matching wallet helper.
    Update {
        /// Show the installed and available versions without installing them.
        #[arg(long, visible_alias = "check")]
        search: bool,
    },
    /// Check mainnet access through the wallet SDK and return the server height.
    Probe { url: String },
    /// Save the server address for this profile (plaintext is allowed only on loopback).
    Endpoint { url: String },
    /// Create one account, confirm its recovery phrase, and encrypt the wallet.
    Init(Endpoint),
    /// Restore the first account from an English phrase or its encrypted backup.
    Restore {
        #[command(flatten)]
        options: Recovery,
        /// Read a passphrase-encrypted Zovereign recovery.age file.
        #[arg(long)]
        backup: Option<PathBuf>,
    },
    /// Import a unified full viewing key via a hidden prompt.
    Watch(Recovery),
    /// Download compact blocks and scan locally. Target a specific block with both options.
    Sync {
        #[arg(long, requires = "hash")]
        height: Option<u32>,
        #[arg(long, requires = "height")]
        hash: Option<String>,
    },
    /// Show the account's shielded receiving address.
    Address {
        /// Show an owned public deposit address for subsequent shielding.
        #[arg(long)]
        transparent: bool,
    },
    /// Show a shielded receiving address, or request an exact amount with a link and a QR code.
    Receive {
        /// Requested amount in ZEC, with up to eight decimal places.
        #[arg(long)]
        amount: Option<String>,
    },
    /// Review and sign one payment. Accepts an address or a single-recipient ZIP 321 URI.
    Send {
        recipient: String,
        /// Exact amount in ZEC (omit for a URI containing an amount).
        amount: Option<String>,
        /// Enter a private text memo at the terminal.
        #[arg(long)]
        memo: bool,
        /// Stable ID for one payment intent.
        #[arg(long)]
        request_id: Option<String>,
    },
    /// Review and shield eligible owned transparent funds.
    Shield {
        #[arg(long)]
        request_id: Option<String>,
    },
    /// Inspect the payment journal, or act on one recorded operation.
    Resume {
        /// Journal operation ID or recorded transaction ID. Omit to list operations.
        #[arg(value_name = "OPERATION_ID_OR_TXID")]
        operation_id: Option<String>,
        /// Review and retry the original finalized transaction bytes.
        #[arg(long, requires = "operation_id", conflicts_with = "abandon")]
        retry: bool,
        /// Release an unbuilt proposal's locks after review.
        #[arg(long, requires = "operation_id")]
        abandon: bool,
    },
    /// Show spendable ZEC and how far the wallet has scanned.
    Balance,
    /// Show locally recorded wallet transactions.
    History {
        /// Reveal the contents of shielded payment memos.
        #[arg(long)]
        memos: bool,
    },
}

impl Recovery {
    fn start(&self, wallet: &zcash_wallet_core::Wallet, cli: &super::Cli) -> Result<Option<u32>> {
        if self.birthday.is_some() || self.full_scan {
            return Ok(self.birthday);
        }
        let interactive = !cli.json && std::io::stdin().is_terminal();
        let date = match &self.date {
            Some(date) => date.clone(),
            None => {
                ensure!(
                    interactive,
                    "Choose --date YYYY-MM-DD, --birthday HEIGHT or --full-scan"
                );
                eprint!("Roughly when did you create this wallet? Enter YYYY-MM-DD or press Enter for a full scan if you don't know: ");
                std::io::stderr().flush()?;
                let mut line = String::new();
                ensure!(
                    std::io::stdin().read_line(&mut line)? > 0,
                    "Recovery cancelled"
                );
                let date = line.trim();
                if date.is_empty() || date.eq_ignore_ascii_case("I don't know") {
                    return Ok(None);
                }
                date.to_owned()
            }
        };
        match wallet.birthday_by_date(&self.node.resolve(wallet)?, &date) {
            Ok(Some(height)) => {
                eprintln!("Creation date {date} UTC. Starting at block {height} with a one-week safety margin. A date too late can miss earlier funds.");
                Ok(Some(height))
            }
            Ok(None) => {
                eprintln!("Creation date {date} precedes the available scan range with the safety margin. Using a full scan.");
                Ok(None)
            }
            Err(error) if interactive => {
                eprint!("{error:#}. Start a full scan instead? [y/N] ");
                std::io::stderr().flush()?;
                let mut answer = String::new();
                std::io::stdin().read_line(&mut answer)?;
                ensure!(
                    answer.trim().eq_ignore_ascii_case("y"),
                    "Recovery cancelled"
                );
                Ok(None)
            }
            Err(error) => Err(error.context(
                "Could not resolve creation date. Check the date and endpoint or use --full-scan",
            )),
        }
    }
}

impl Wallet {
    pub(super) fn resume_command(&self, payment: &zcash_wallet_core::BlockedPayment) -> String {
        let id = payment.operation_id();
        match &self.wallet_dir {
            None => format!("zcash-wallet-cli resume {id}"),
            Some(path) => {
                let directory = std::path::absolute(path).unwrap_or_else(|_| path.clone());
                let arg = quote_wallet_dir(&directory);
                format!("zcash-wallet-cli --wallet-dir={arg} resume {id}")
            }
        }
    }

    pub(super) fn print_command(
        &self,
        value: &Value,
        output: &mut std::io::StdoutLock<'_>,
    ) -> Result<bool> {
        let Some(action) = &self.command else {
            return Ok(false);
        };
        match action {
            Action::Update { .. } => {
                writeln!(
                    output,
                    "{}",
                    value["status"].as_str().context("Missing update status")?
                )?;
                if let Some(next) = value["next"].as_str() {
                    writeln!(output, "{next}")?;
                } else {
                    for (label, installed, available) in [
                        ("CLI", "installed_cli", "available_cli"),
                        ("Wallet helper", "installed_helper", "available_helper"),
                    ] {
                        writeln!(
                            output,
                            "{label}: {} installed, {} available",
                            value[installed].as_str().unwrap_or("none"),
                            value[available].as_str().unwrap_or("none")
                        )?;
                    }
                }
            }
            Action::Receive { amount: Some(_) } => super::receive::print_request(
                output,
                value["uri"].as_str().context("Missing payment link")?,
            )?,
            Action::Receive { amount: None } => writeln!(
                output,
                "{}",
                value["address"]
                    .as_str()
                    .context("Missing receiving address")?
            )?,
            _ => return Ok(false),
        }
        Ok(true)
    }
}

fn approve(review: &Value) -> Result<bool> {
    let mut tty = OpenOptions::new()
        .read(true)
        .write(true)
        .open("/dev/tty")
        .context("A private terminal is required for payment approval")?;
    writeln!(tty, "{}", approval::render(review)?)?;
    write!(
        tty,
        "Type approve to authorize this exact action, or press Enter to cancel: "
    )?;
    tty.flush()?;
    let mut line = String::new();
    BufReader::new(&tty).read_line(&mut line)?;
    Ok(line.trim_end() == "approve")
}

// Ordinary paths use POSIX quoting. For control or non-UTF-8 bytes, use Bash/Zsh
// byte escapes so the copyable command stays on one line in the terminal.
fn quote_wallet_dir(path: &std::path::Path) -> String {
    let bytes = path.as_os_str().as_encoded_bytes();
    if bytes.iter().all(|b| (b' '..=b'~').contains(b)) {
        return format!("'{}'", path.to_string_lossy().replace('\'', "'\"'\"'"));
    }
    format!("$'{}'", bytes.escape_ascii())
}

fn wallet_root(path: Option<&std::path::Path>) -> Result<PathBuf> {
    let root = match path {
        Some(path) => path.to_owned(),
        None => {
            let base = env::var_os("XDG_DATA_HOME")
                .map(PathBuf::from)
                .filter(|p| p.is_absolute())
                .or_else(|| {
                    env::var_os("HOME").map(|home| PathBuf::from(home).join(".local/share"))
                })
                .context("Set HOME or --wallet-dir")?;
            base.join("zovereign/wallet")
        }
    };
    Ok(root)
}

impl Endpoint {
    fn resolve(&self, wallet: &zcash_wallet_core::Wallet) -> Result<String> {
        match &self.endpoint {
            Some(url) => Ok(url.clone()),
            None => Ok(wallet
                .saved_endpoint()?
                .unwrap_or_else(|| "http://127.0.0.1:9067".to_owned())),
        }
    }
}

pub(super) fn run(cli: &super::Cli) -> Result<Value> {
    let Some(action) = &cli.wallet.command else {
        ensure!(!cli.json && std::io::stdin().is_terminal() && std::io::stdout().is_terminal()
                && std::io::stderr().is_terminal(),
            "Choose a wallet command. Run zcash-wallet-cli --help, or run zcash-wallet-cli in a private terminal for guided setup");
        let root = wallet_root(cli.wallet.wallet_dir.as_deref())?;
        return guided::run(&zcash_wallet_core::Wallet::open(&root)?, cli);
    };
    let root = wallet_root(cli.wallet.wallet_dir.as_deref())?;
    if let Action::Update { search } = action {
        return super::update::run(
            &root,
            if *search {
                super::update::Mode::Search
            } else {
                super::update::Mode::Install
            },
        );
    }
    let wallet = zcash_wallet_core::Wallet::open(&root)?;
    if let Action::Probe { url } = action {
        return Ok(
            serde_json::json!({"endpoint": url, "height": wallet.tip(url)?, "chain": "main"}),
        );
    }
    if let Action::Endpoint { url } = action {
        let saved = wallet.saved_endpoint()?;
        if saved.as_ref() != Some(url) {
            if saved.is_some() && !cli.yes {
                use std::io::IsTerminal;
                ensure!(
                    !cli.json && std::io::stdin().is_terminal(),
                    "Confirm the endpoint switch with --yes"
                );
                eprint!("Switch the local wallet to {url}? [y/N] ");
                std::io::stderr().flush()?;
                let mut answer = String::new();
                std::io::stdin().read_line(&mut answer)?;
                ensure!(
                    matches!(answer.trim(), "y" | "Y"),
                    "Endpoint switch cancelled"
                );
            }
            wallet.save_endpoint(url)?;
        }
        return Ok(serde_json::json!({"endpoint": url, "saved": true}));
    }
    let creating = matches!(
        action,
        Action::Init(_) | Action::Restore { .. } | Action::Watch(_)
    );
    if creating {
        ensure!(!wallet.exists(), "Wallet already exists");
    } else {
        ensure!(
            wallet.exists(),
            "No wallet here. Use init, restore or watch first"
        );
    }
    if let Action::Init(options) = action {
        eprintln!(
            "Connected to mainnet at block {}",
            wallet.tip(&options.resolve(&wallet)?)?
        );
    }
    let birthday = match action {
        Action::Restore { options, .. } | Action::Watch(options) => options.start(&wallet, cli)?,
        _ => None,
    };
    let password = if creating {
        new_password()?
    } else {
        password()?
    };
    let mut progress = |height| eprintln!("Scanned through block {height}");
    match action {
        Action::Update { .. } | Action::Probe { .. } | Action::Endpoint { .. } => {
            unreachable!("handled before unlocking")
        }
        Action::Init(options) => create_new(&wallet, &options.resolve(&wallet)?, &password),
        Action::Restore { options, backup } => restore(
            &wallet,
            &options.node.resolve(&wallet)?,
            birthday,
            backup.as_deref(),
            &password,
        ),
        Action::Watch(options) => {
            let view = hidden("Unified full viewing key: ")?;
            wallet.create(
                Source::View(&view),
                &options.node.resolve(&wallet)?,
                birthday,
                &password,
                &mut progress,
            )
        }
        Action::Sync { height, hash } => {
            let result = synchronize(&wallet, height.zip(hash.as_deref()), &password, cli)?;
            if cli.json {
                Ok(result)
            } else {
                sync_complete(&result)
            }
        }
        Action::Address { transparent } => wallet.read(
            if *transparent {
                Read::TransparentAddress
            } else {
                Read::Address
            },
            &password,
            &mut progress,
        ),
        Action::Receive { amount } => wallet.read(
            amount.as_deref().map_or(Read::Address, Read::Receive),
            &password,
            &mut progress,
        ),
        Action::Send {
            recipient,
            amount,
            memo,
            request_id,
        } => {
            let text = if *memo {
                Some(hidden("Private memo: ")?)
            } else {
                None
            };
            wallet.payment(
                Payment::Send {
                    recipient,
                    amount: amount.as_deref(),
                    memo: text.as_ref().map(|s| s.as_str()),
                    request_id: request_id.as_deref(),
                },
                &password,
                &mut approve,
            )
        }
        Action::Shield { request_id } => wallet.payment(
            Payment::Shield {
                request_id: request_id.as_deref(),
            },
            &password,
            &mut approve,
        ),
        Action::Resume {
            operation_id,
            retry,
            abandon,
        } => {
            let mode = if *retry {
                PaymentRecovery::Retry
            } else if *abandon {
                PaymentRecovery::Abandon
            } else {
                PaymentRecovery::Inspect
            };
            wallet.payment(
                Payment::Resume {
                    operation_id: operation_id.as_deref(),
                    mode,
                },
                &password,
                &mut approve,
            )
        }
        Action::Balance => wallet.read(
            if cli.json {
                Read::Balance
            } else {
                Read::BalanceReport
            },
            &password,
            &mut progress,
        ),
        Action::History { memos } => wallet.read(
            match (cli.json, memos) {
                (true, false) => Read::History,
                (true, true) => Read::HistoryWithMemos,
                (false, false) => Read::HistoryReport,
                (false, true) => Read::HistoryReportWithMemos,
            },
            &password,
            &mut progress,
        ),
    }
}

fn password() -> Result<Zeroizing<String>> {
    let password = hidden("Wallet encryption passphrase: ")?;
    ensure!(!password.is_empty(), "Enter a nonempty wallet passphrase");
    Ok(password)
}

fn new_password() -> Result<Zeroizing<String>> {
    let password = password()?;
    ensure!(
        password.as_str() == hidden("Confirm wallet encryption passphrase: ")?.as_str(),
        "Passphrases differ"
    );
    Ok(password)
}

fn create_new(wallet: &zcash_wallet_core::Wallet, endpoint: &str, password: &str) -> Result<Value> {
    let phrase = new_phrase()?;
    let mut tty = OpenOptions::new().write(true).open("/dev/tty")?;
    let words: Vec<_> = phrase.split_whitespace().collect();
    writeln!(
        tty,
        "Write down these 24 recovery words privately and in order:"
    )?;
    for (row, group) in words.chunks(4).enumerate() {
        for (column, word) in group.iter().enumerate() {
            write!(tty, "{:>2}. {word:<8}  ", row * 4 + column + 1)?;
        }
        writeln!(tty)?;
    }
    writeln!(tty, "You need all 24 words to restore this wallet. Check three words from your written backup. Press Enter to cancel.")?;
    for index in rand::seq::index::sample(&mut rand::rngs::OsRng, words.len(), 3) {
        loop {
            let answer = hidden(&format!("Word #{} from your backup: ", index + 1))?;
            let answer = answer.trim();
            ensure!(
                !answer.is_empty(),
                "Backup check cancelled. Wallet was not created."
            );
            if words[index].eq_ignore_ascii_case(answer) {
                break;
            }
            writeln!(
                tty,
                "That word did not match. Check its position on your written backup and try again."
            )?;
        }
    }
    wallet.create(
        Source::New(&phrase),
        endpoint,
        None,
        password,
        &mut |height| eprintln!("Scanned through block {height}"),
    )
}

fn restore(
    wallet: &zcash_wallet_core::Wallet,
    endpoint: &str,
    birthday: Option<u32>,
    backup: Option<&std::path::Path>,
    password: &str,
) -> Result<Value> {
    let phrase = match backup {
        Some(path) => read_backup(path, &hidden("Original backup passphrase: ")?)?,
        None => recovery_phrase(&hidden("English recovery phrase: ")?)?,
    };
    wallet.create(
        Source::Restore(&phrase),
        endpoint,
        birthday,
        password,
        &mut |height| eprintln!("Scanned through block {height}"),
    )
}

fn synchronize(
    wallet: &zcash_wallet_core::Wallet,
    target: Option<(u32, &str)>,
    password: &str,
    cli: &crate::Cli,
) -> Result<Value> {
    let mut display = sync_progress::Display::new();
    let result = wallet.read_with_progress(Read::Sync(target), password, &mut |sample| {
        if !cli.json {
            display.update(sample);
        }
    });
    display.finish();
    result
}

fn sync_complete(value: &Value) -> Result<Value> {
    let height = value["target"]["height"]
        .as_u64()
        .context("Missing sync target height")?;
    Ok(Value::String(format!(
        "Sync complete at block {height} (100%)."
    )))
}

#[cfg(test)]
mod blocked_payment_tests {
    use super::quote_wallet_dir;
    use std::{ffi::OsStr, os::unix::ffi::OsStrExt, path::Path, process::Command};

    #[test]
    fn suggested_wallet_directory_is_one_exact_shell_argument() {
        for bytes in [
            b"/tmp/Bob's wallet $1".as_slice(),
            b"/tmp/line\nBob's wallet \\ \xff",
        ] {
            let argument = quote_wallet_dir(Path::new(OsStr::from_bytes(bytes)));
            assert!(!argument.contains('\n'));
            let output = Command::new("/bin/bash")
                .args(["-c", &format!("printf '%s' --wallet-dir={argument}")])
                .output()
                .unwrap();
            assert!(output.status.success());
            assert_eq!(output.stdout, [b"--wallet-dir=".as_slice(), bytes].concat());
        }
    }
}
