use anyhow::{bail, ensure, Context, Result};
use serde_json::{json, Value};
use std::{
    fs::{self, File},
    io,
    os::{fd::AsFd, unix::fs::symlink},
    path::Path,
    process::{Command, Stdio},
};
use zcash_wallet_core::{install_dir, RELEASES_DIR};

const REPO: &str = "https://github.com/zcashlabs/zcash-wallet-cli";
const NAME: &str = "zcash-wallet-cli";

fn version(tag: &str) -> Result<[u64; 3]> {
    let parts: Vec<_> = tag
        .strip_prefix('v')
        .context("Expected a stable wallet release tag")?
        .split('.')
        .collect();
    ensure!(
        parts.len() == 3
            && parts.iter().all(|n| !n.is_empty()
                && n.bytes().all(|b| b.is_ascii_digit())
                && (n.len() == 1 || !n.starts_with('0'))),
        "Invalid stable wallet version {tag}"
    );
    Ok([parts[0].parse()?, parts[1].parse()?, parts[2].parse()?])
}

fn installer() -> Command {
    let mut cmd = Command::new("/bin/sh");
    cmd.args([
        "-c",
        include_str!("../../../scripts/install-cli.sh"),
        "install-cli.sh",
    ]);
    cmd
}

fn latest() -> Result<Option<String>> {
    let result = Command::new("curl")
        .args([
            "--silent",
            "--show-error",
            "--head",
            "--location",
            "--proto",
            "=https",
            "--proto-redir",
            "=https",
            "--connect-timeout",
            "5",
            "--max-time",
            "20",
            "--output",
            "/dev/null",
            "--write-out",
            "%{http_code} %{url_effective}",
        ])
        .arg(format!("{REPO}/releases/latest"))
        .output()
        .context("Start curl to check wallet releases")?;
    ensure!(
        result.status.success(),
        "Could not check wallet releases. Check your connection and retry."
    );
    let text = std::str::from_utf8(&result.stdout)?.trim();
    let (status, url) = text.split_once(' ').context("Invalid release response")?;
    if status == "404" || status == "200" && url.trim_end_matches('/') == format!("{REPO}/releases")
    {
        return Ok(None);
    }
    ensure!(status == "200", "Release service returned HTTP {status}");
    let tag = url
        .strip_prefix(&format!("{REPO}/releases/tag/"))
        .context("Unexpected wallet release location")?;
    version(tag)?;
    Ok(Some(tag.to_string()))
}

fn installed_helper(dir: &Path, root: &Path, tag: &str) -> Option<String> {
    [
        dir.join(RELEASES_DIR).join(tag).join("helper"),
        root.join("bundles").join(&tag[1..]),
    ]
    .into_iter()
    .find(|p| {
        fs::read_to_string(p.join("VERSION")).is_ok_and(|v| v.trim() == tag)
            && p.join("bin/node").is_file()
            && p.join("dist/helper.js").is_file()
    })
    .map(|_| tag.to_owned())
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Mode {
    Search,
    Install,
}

pub(super) fn run(root: &Path, mode: Mode) -> Result<Value> {
    let Some(current) = option_env!("ZCASH_WALLET_RELEASE_VERSION") else {
        let helper = std::env::var_os("ZCASH_WALLET_DEV_BUNDLE")
            .or_else(|| std::env::var_os("ZOVEREIGN_DEV_WALLET_BUNDLE"))
            .and_then(|p| fs::read_to_string(Path::new(&p).join("VERSION")).ok());
        return Ok(json!({
            "status": "Source build",
            "installed_cli": "dev",
            "installed_helper": helper.as_deref().map(str::trim),
            "next": "Rebuild the CLI and helper from the same checkout using docs/wallet.md, or install a signed release with scripts/install-cli.sh."
        }));
    };
    let current = format!("v{current}");
    let installed = version(&current)?;
    let exe = std::env::current_exe()?;
    let dir = install_dir(&exe).context("Locate the wallet installation")?;
    let helper = installed_helper(dir, root, &current);
    let latest = latest()?;
    let mut report = json!({"installed_cli":current,"installed_helper":helper,"available_cli":latest,"available_helper":latest});
    let Some(tag) = latest else {
        report["status"] = json!("No stable wallet release published");
        return Ok(report);
    };
    let assets = installer().args(["--search-pair", &tag]).output()?;
    ensure!(
        assets.status.success(),
        "Could not check matching release assets: {}",
        String::from_utf8_lossy(&assets.stderr).trim()
    );
    let assets = std::str::from_utf8(&assets.stdout)?;
    let mut found = assets.lines();
    let cli_available = found.next() == Some("available");
    let helper_available = found.next() == Some("available");
    if !cli_available || !helper_available {
        if !cli_available {
            report["available_cli"] = Value::Null;
        }
        if !helper_available {
            report["available_helper"] = Value::Null;
        }
        ensure!(mode == Mode::Search, "Release {tag} is missing a matching CLI or helper for this platform. The previous wallet remains active");
        report["status"] = json!("Incomplete release for this platform");
        return Ok(report);
    }
    let available = version(&tag)?;
    if available < installed || available == installed && helper.is_some() {
        report["status"] = json!(if available < installed {
            "Installed CLI is newer than the published release"
        } else {
            "Wallet is up to date"
        });
        return Ok(report);
    }
    if mode == Mode::Search {
        report["status"] = json!(if available == installed {
            "Matching helper available"
        } else {
            "Wallet update available"
        });
        return Ok(report);
    }
    activate(dir, &current, helper.as_deref(), &tag)?;
    report["installed_cli"] = json!(tag);
    report["installed_helper"] = json!(tag);
    report["status"] = json!("Wallet updated");
    Ok(report)
}

fn activate(dir: &Path, current: &str, helper: Option<&str>, tag: &str) -> Result<()> {
    let public = dir.join(NAME);
    let lock = File::open(dir)?;
    lock.try_lock()
        .context("Another wallet installation update is running")?;
    // current_exe may name the public path even after another process replaced it.
    let active = Command::new(&public)
        .arg("--version")
        .output()
        .context("Locate the installed CLI to update")?;
    ensure!(
        active.status.success()
            && String::from_utf8_lossy(&active.stdout).trim()
                == format!("{NAME} {}", &current[1..]),
        "The active CLI changed. Run the installed zcash-wallet-cli update again"
    );
    eprintln!(
        "Updating CLI {current} and helper {} to {tag}. Verifying both downloads…",
        helper.unwrap_or("(not installed)")
    );
    let releases = dir.join(RELEASES_DIR);
    fs::create_dir_all(&releases).context(
        "Create the release directory beside the CLI. Check installation directory permissions",
    )?;
    let stage = tempfile::tempdir_in(&releases)?;
    let pair = stage.path().join("pair");
    fs::create_dir(&pair)?;
    let result = installer()
        .args(["--pair", tag])
        .arg(&pair)
        .stdin(Stdio::null())
        .stdout(Stdio::from(io::stderr().as_fd().try_clone_to_owned()?))
        .status()?;
    ensure!(
        result.success(),
        "Release verification or staging failed. The previous wallet remains active"
    );
    let final_pair = releases.join(tag);
    if final_pair.exists() {
        // A prior run may have stopped between publishing the pair and switching the CLI.
        let identical = Command::new("diff")
            .args(["-qr"])
            .arg(&pair)
            .arg(&final_pair)
            .output()?;
        if !identical.status.success() {
            bail!("The previously staged {tag} differs from the verified release. The active wallet was preserved");
        }
    } else {
        fs::rename(&pair, &final_pair)?;
    }
    File::open(&releases)?.sync_all()?;
    let link = stage.path().join("activate");
    symlink(Path::new(RELEASES_DIR).join(tag).join(NAME), &link)?;
    fs::rename(link, public).context("Activate the verified CLI and helper pair")?;
    File::open(dir)?.sync_all()?;
    Ok(())
}
