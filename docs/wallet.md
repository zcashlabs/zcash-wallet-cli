# Use your wallet

Use this guide on the computer where you want to keep the wallet. For a Linux wallet on a remote server, SSH into that server. For a Mac wallet, run the commands in Terminal on the Mac. Use a disposable wallet and test funds while the CLI is in development.

## Install from source

You need Git, a C compiler, stable Rust 1.89 or later, and Node.js 22 with npm to build the helper. On macOS, install the Xcode Command Line Tools with `xcode-select --install` if needed. On Ubuntu, `sudo apt install git build-essential curl libdigest-sha-perl util-linux tar xz-utils gzip` provides the system tools. [Install Rust](https://rustup.rs/) · [Get Node.js 22 with npm](https://nodejs.org/en/download/archive/v22.23.4)

```sh
rustc --version
node --version
npm --version
```

Continue when Node prints `v22.x` and npm prints a version. If either command is missing or Node is a different major, select Node 22 before building:

- **Linux:** Install nvm if needed, open a new shell, then run `nvm install 22`. This installs Node and npm for your user. [nvm installation](https://github.com/nvm-sh/nvm#installing-and-updating)
- **macOS with Homebrew:** Run `brew install node@22`, then `export PATH="$(brew --prefix node@22)/bin:$PATH"`. If you already use nvm, `nvm install 22` also works.

Clone once. If you already copied the checkout to this computer, open its directory and start at `cargo install`.

```sh
git clone https://github.com/zcashlabs/zcash-wallet-cli.git
cd zcash-wallet-cli
cargo install --locked --path crates/zcash-wallet-cli --root "$HOME/.local"
export PATH="$HOME/.local/bin:$PATH"
zcash-wallet-cli --version
```

## Install the wallet helper

In the same checkout and terminal, set a permanent location for the helper:

```sh
export ZCASH_WALLET_DEV_BUNDLE="$HOME/.local/share/zcash-wallet-cli/helper/dev"
```

Add both `export` lines above (CLI `PATH` and `ZCASH_WALLET_DEV_BUNDLE`) to your shell login file so the wallet works after you reconnect. Use `~/.zprofile` for a standard macOS Zsh login. For Bash use the first existing file among `~/.bash_profile`, `~/.bash_login` and `~/.profile`, or create `~/.profile`.

In the same zcash-wallet-cli checkout you used to install the CLI, run this block. It
builds the helper for your CPU. The last command prints its bundled Node.js version.

```sh
(
  set -eu
  case "$(uname -s)/$(uname -m)" in
    Darwin/arm64) platform=darwin-arm64 ;;
    Darwin/x86_64) platform=darwin-amd64 ;;
    Linux/x86_64) platform=linux-amd64 ;;
    Linux/aarch64|Linux/arm64) platform=linux-arm64 ;;
    *) echo "Unsupported wallet platform" >&2; exit 1 ;;
  esac
  bundle="${ZCASH_WALLET_DEV_BUNDLE:?Set the helper path above first}"
  output="$HOME/.cache/zcash-wallet-cli/build"
  sh scripts/build-wallet-helper.sh "$platform" dev "$output"
  mkdir -p "$bundle"
  tar -xzf "$output/zcash-wallet-helper-dev-$platform.tar.gz" -C "$bundle"
  "$bundle/bin/node" --version
)
```

<a id="choose-your-endpoint"></a>
<a id="first-use"></a>

## Run the wallet for the first time

Use a private terminal. A signed installation finds or installs its matching helper automatically. For a source build, complete the helper step above first.

```sh
zcash-wallet-cli
```

1. Choose **Create a wallet** or **Restore a wallet**. If you have already saved a working connection, the wallet uses it.
2. Choose **This computer** to use a local Zovereign node. Press Enter for the default wallet server at `http://127.0.0.1:9067`, or enter your wallet server URL. For SSH, choose **A server over SSH** as described below. The wallet checks the connection before requesting recovery words.
3. Choose your wallet encryption passphrase. For a new wallet, write down all 24 recovery words privately and in order. The CLI asks for three randomly chosen words from your backup before creating the wallet. You need all 24 to restore it. To restore, enter the approximate creation date or press Enter for a full scan, then enter your original recovery words at the hidden prompt. Keep the printed birthday height with your backup.
4. Your shielded address appears before the wallet scans for payments. You can receive at that address while syncing. Wait for sync to finish before checking the balance. If you exit after the wallet was saved, reopen it with the same command and run `zcash-wallet-cli sync` to continue.

<a id="use-a-mac-wallet-with-a-node-on-your-linux-server"></a>

### Connect to a node on another computer

Choose **A server over SSH**. Enter the login you normally use with SSH, such as `alice@my-node`, or an alias from your SSH config. Press Enter for the remote wallet port (`9067` on a standard Zovereign installation). The CLI picks a local port and opens a tunnel for you. SSH uses its usual host key check and login on your computer. The node needs a working SSH login with port forwarding and a Unix shell.

If the connection fails, check that you can log in with `ssh alice@my-node`. On the node host run `zovereign health` and check the published wallet port with `zovereign --json connect`. Retry in the wallet. Only a connection that passes the guided check is saved.

## Daily commands

Run `zcash-wallet-cli` again to see your shielded address, last scanned block, spendable balance when available, and one next action. You can also run commands directly:

```sh
zcash-wallet-cli sync
zcash-wallet-cli receive
zcash-wallet-cli balance
zcash-wallet-cli history
zcash-wallet-cli history --memos
```

For scripts, pass an explicit command. For example, `zcash-wallet-cli --json probe http://127.0.0.1:9067` checks a local wallet server. To switch servers, run `zcash-wallet-cli endpoint URL` and confirm.

`balance` shows shielded ZEC available to send now. Transparent ZEC has its own line showing how much is ready to shield before fees. A partial scan shows its last fully scanned block. An unfunded wallet with a complete scan shows zero. If the balance is unavailable, sync again. `history` labels incoming payments as shielded, transparent, or both using the outputs your account received. It shows “fund type unavailable” when the wallet lacks the output details for a receipt. Shielded payments with a known memo show `Memo available`. In a private terminal, run `history --memos` to read sent and received text. Each memo identifies its direction, pool and output number. Empty, binary and unavailable memos have separate labels. Transparent outputs have no memo field. Use `--json history --memos` to include memo details in a script.

Each row also shows the payment state, transaction ID, and the mined block and outgoing fee when known. Run `sync` to refresh your wallet. For scripts, `--json balance` and `--json history` return the original SDK fields with monetary amounts in zatoshis (100,000,000 per ZEC). To exercise payments with test coins, follow the [wallet test guide](testing/test-wallet.md).

After mining, sync and run `balance` to see how many confirmations a pending receipt, change output or shielding payment still needs. The current wallet policy requires at least three. If the SDK still marks a payment pending at that point, the CLI says so. Sync again after the next block. On mainnet, a recent block-time sample can also give a rough wait. Regtest blocks are mined on demand. An unmined payment has no confirmation countdown. For a partial scan, sync first. Transparent funds must be shielded before a shielded send.

When you run `zcash-wallet-cli sync`, the wallet shows its saved block and `Checking chain tip…` while it asks your node how far to scan. Once it knows the target, it shows the fully scanned block, target block, and percentage. The time estimate appears after the scan advances steadily and returns to `ETA unknown` if it stalls. A short sync can finish before there is enough data for an estimate.

You can press **Ctrl+C** and run `zcash-wallet-cli sync` again. The wallet continues from its last saved block. If it is already caught up, a tip check can go straight to the completion message. The percentage starts over for the remaining range. Once the wallet verifies the target, it prints `Sync complete at block … (100%).` Use `zcash-wallet-cli --json sync` for the structured result in scripts.

## After a new SSH login

Log in as the same user and run `zcash-wallet-cli` from any directory. For a connection saved with **A server over SSH**, the CLI reconnects when needed. If you saved a URL pointing to a manually started tunnel, reopen that tunnel first. Your default profile is `~/.local/share/zovereign/wallet/profile/profile.json`.
If you use an absolute `XDG_DATA_HOME`, it is under `$XDG_DATA_HOME/zovereign/wallet/` instead.
If you chose a custom `--wallet-dir`, keep using that path, for example
`zcash-wallet-cli --wallet-dir "$HOME/restored-wallet" balance`. Use the same
path with `zcash-wallet-cli --wallet-dir "$HOME/restored-wallet" endpoint https://your-wallet-server.example` when changing its server, substituting your server URL.

If the shell can’t find `zcash-wallet-cli`, try `"$HOME/.local/bin/zcash-wallet-cli" --version`.
If the helper can’t be found, try `"$ZCASH_WALLET_DEV_BUNDLE/bin/node" --version`.
Check that your login file contains the exports from the CLI and helper install steps.

## Request a payment

To receive any amount, share the shielded address printed by the first command. To request exactly 0.002 ZEC, use the second.

```sh
zcash-wallet-cli receive
zcash-wallet-cli receive --amount 0.002
```

The second command prints a ZIP 321 payment link and a QR code generated on your computer. The sender can scan it with a compatible wallet or copy the link into `zcash-wallet-cli send "$PAYMENT_URI"`. The sender reviews the address, amount and fee before approving. Creating the request moves no funds.

To capture just the link, run `PAYMENT_URI=$(zcash-wallet-cli receive --amount 0.002)`. Use a positive decimal amount with up to eight decimal places. To try a transfer with disposable coins, follow the [wallet test guide](testing/test-wallet.md).

## Send and shield

Run `zcash-wallet-cli sync` and check the scanned balance. For a payment to one address, enter the recipient and an exact decimal amount in ZEC. Add `--memo` for a private text prompt. A single-recipient `zcash:ADDRESS?amount=...&memo=...` URI is also supported with an optional unpadded base64url memo. Indexed recipients and other URI parameters are rejected.

```sh
zcash-wallet-cli send "$RECIPIENT" 0.0125
zcash-wallet-cli send "$RECIPIENT" 0.0125 --memo
zcash-wallet-cli send "$PAYMENT_URI"
```

Check the full recipient address, the amount they receive, your network fee and the total (amount plus fee). Your change stays in your wallet. A pasted address and a scanned payment link show the same review. The receiver is labeled **shielded** or **public**, and the review shows the memo when present. For a public receiver, anyone can see the recipient address and amount on the blockchain. Type `approve` to sign the exact proposal locally. Enter cancels and releases its locks. Payment approval always requires the terminal, including with `--yes` or `--json`. The final structured result includes the operation ID and the transaction IDs reported by the SDK. Submission and mining are separate events.

To shield a transparent deposit, obtain the wallet's public receiving address, sync after confirmations, then review the shielding proposal. Shielding links the transparent inputs on chain. Their earlier history and the amount entering the pool remain visible.

```sh
zcash-wallet-cli address --transparent
zcash-wallet-cli sync
zcash-wallet-cli shield
```

Ordinary payments use the SDK's default Ironwood spending and change policy. Only `shield` enables owned transparent inputs. Both use ZIP 317 fees and require three confirmations under the bundled policy.

## An interrupted payment

Start with the operation journal. A timeout can mean that the node already accepted the transaction. The default `resume` invocation lists recorded operations. With a journal operation ID or transaction ID, it looks up the recorded transaction and checks the node when finalized bytes exist.

```sh
zcash-wallet-cli resume
zcash-wallet-cli resume "$OPERATION_ID"
zcash-wallet-cli resume "$OPERATION_ID" --retry
zcash-wallet-cli resume "$OPERATION_ID" --abandon
```

`--retry` requires a fresh observation, a retryable finalized transaction, and explicit approval. It can submit only the bytes retained under that operation. Transactions already observed in the mempool or chain require no resubmission. `--abandon` releases an unbuilt proposal after confirmation. A partially built operation without retryable bytes needs diagnosis. Keep the wallet database and its journal; a phrase restores account authority but does not recover submission attempts.

The CLI handles one unresolved payment at a time. If a new send or shielding request is blocked, the CLI shows the earlier payment’s last recorded state and prints its exact inspection command. Run that command to check the earlier payment. The blocked request sent no funds, and inspection does not broadcast. With `--json`, the error also includes `operation_id`, `last_known_state`, and `resume_command`. Use `--request-id` with `send` or `shield` to give a single intent a stable identifier. After an interruption, use `resume` before creating another payment.

## Recovery and watch-only access

Start with an empty private directory for a second profile. Run `restore` or `watch` and enter the approximate creation date when asked. Press Enter if you don’t know. The CLI uses your selected node to find a block at least a week before the start of that UTC date. A date too late can miss older funds. Choose an earlier date or a full scan if unsure. For scripts, use one of `--date YYYY-MM-DD`, `--birthday HEIGHT` or `--full-scan`. If the node cannot resolve a date, use a full scan and sync when it is reachable. The phrase flow supports account index zero and an empty BIP39 passphrase. The encryption passphrase is separate.

```sh
zcash-wallet-cli --wallet-dir "$HOME/restored-wallet" restore
zcash-wallet-cli --wallet-dir "$HOME/view-wallet" watch --date 2026-04-01
zcash-wallet-cli --wallet-dir "$HOME/view-wallet" sync
```

For example, run `zcash-wallet-cli watch --birthday "$BIRTHDAY" --endpoint https://wallet.example:443` to use your own TLS endpoint. The CLI prompts privately for the phrase or **unified full viewing key**. The viewing key can reveal account activity and cannot authorize payments. Keep it private. The node receives the SDK's chain queries. Your recovery phrase and database key travel only through a local process pipe.

Wallet files live in `$XDG_DATA_HOME/zovereign/wallet` or `~/.local/share/zovereign/wallet`. The SDK encrypts the SQLite database and journal; Rust derives the key with Argon2id (64 MiB, three iterations, one lane, random 16-byte salt). A phrase-backed wallet also has `profile/recovery.age`, encrypted with the wallet passphrase using age's passphrase format. Back up the phrase or this file and its passphrase separately from the host. A watch-only profile can be recovered from its original viewing key.

```sh
zcash-wallet-cli --wallet-dir "$HOME/restored-wallet" restore \
  --backup /path/to/recovery.age --birthday "$BIRTHDAY"
```

## Update a signed installation

Run `zcash-wallet-cli update --search` (or `--check`) to see the installed and available CLI and helper. Run `zcash-wallet-cli update` to install both. It verifies their signed checksums for your platform before switching the executable. An interrupted download or a missing helper leaves the previous installation usable. If you built from source, repeat the CLI and helper build steps above from the same updated checkout.

During the first wallet use after a release upgrade, the CLI locks and copies the closed database, opens the copy with the previous and new helpers, compares the stored account, scan state and amounts, and switches the active directory only after a match. The previous database stays in the private profile. Do not operate both copies independently. Node-container replacement does not move wallet files.

<a id="test-a-source-build"></a>
<a id="send-and-receive-between-two-local-wallets"></a>
<a id="run-the-wallet-commands-by-hand-on-regtest"></a>

For automated and manual tests, see the [wallet test guide](testing/test-wallet.md) and the [interactive Regtest walkthrough](testing/test-wallet.md#run-the-wallet-commands-by-hand-on-regtest).
