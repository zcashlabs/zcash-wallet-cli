# Use your wallet

Install the [standalone CLI](../README.md#install-from-source), then build the helper on the computer that will hold your wallet keys. Have a compatible mainnet server address ready. If you operate a Zovereign node, run `zovereign health` on the node host to confirm it is ready.

<a id="install-from-source"></a>

## Install the wallet helper

Run this as the user who installed the CLI. On macOS, use an Apple Silicon or
Intel Mac with the system `/usr/bin/perl`. On Linux, use AMD64 or ARM64 with
glibc and `/usr/bin/flock`. These tools let the SDK lock the encrypted wallet
database while it is open. Building the helper needs Node.js 22 with npm, curl,
shasum and tar (gzip on macOS, xz and gzip on Linux).
On Ubuntu, `sudo apt install curl libdigest-sha-perl util-linux tar xz-utils gzip`
provides the system tools. [Get Node.js and npm](https://nodejs.org/en/download)

Add this line to the same shell login file you used for the CLI, and run it
in your current terminal. It tells the wallet where to find the helper after
you log back in.

```sh
export ZCASH_WALLET_DEV_BUNDLE="$HOME/.local/share/zcash-wallet-cli/helper/dev"
```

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

<a id="first-use"></a>

## Connect and create your wallet

If the wallet and node share a machine, test the local server address below. If they run on different machines, use the [SSH connection instructions](#connect-to-a-node-on-another-computer).

```sh
zcash-wallet-cli probe http://127.0.0.1:9067
```

For a **new wallet**, run the next command once in a private terminal. Choose
a passphrase, write down the 24 recovery words privately, and record the
birthday block height. If you already have a CLI wallet, go straight to sync.
If you’re bringing back a previous wallet, use [wallet recovery](#recovery-and-watch-only-access).

```sh
zcash-wallet-cli init
```

Sync your wallet, then check its balance. The result is in zatoshis
(100,000,000 per ZEC). A new, unfunded wallet should show zero once synced.

```sh
zcash-wallet-cli sync
zcash-wallet-cli balance
```

Use `zcash-wallet-cli address` to get your shielded receiving address and
`zcash-wallet-cli history` to see transactions.

<a id="use-a-mac-wallet-with-a-node-on-your-linux-server"></a>

### Connect to a node on another computer

Use this route for a Mac wallet with a Linux server, or for a Linux wallet on a separate computer. The wallet stores your keys and scans blocks locally. Only the node host needs Docker and space for the full chain.

1. On the server, run `zovereign health` and confirm `ready: true`.
2. On the wallet computer, open a separate terminal for the tunnel. Replace `user@your-node` with your SSH login. If the server publishes lightwalletd on a custom port, replace the final `9067`.

   ```sh
   ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:19068:127.0.0.1:9067 user@your-node
   ```

   Leave that terminal open while using the wallet. A quiet terminal after login is expected.

3. In your original wallet terminal, test the local end of the tunnel. Look for `"chain":"main"` and a recent `height`.

   ```sh
   export WALLET_ENDPOINT=http://127.0.0.1:19068
   zcash-wallet-cli --json probe "$WALLET_ENDPOINT"
   ```

   If SSH reports `Address already in use`, replace `19068` with the same free local port in both commands and test again.

4. For a **new wallet**, run `zcash-wallet-cli init --endpoint "$WALLET_ENDPOINT"` and back up the recovery words and birthday height. Run `zcash-wallet-cli sync` and `zcash-wallet-cli balance`. On later logins, reopen the tunnel on the same port and run `zcash-wallet-cli sync` with the saved endpoint.

To test with disposable wallets, follow the [six-step macOS and Linux wallet test flow](testing/test-wallet.md). It checks sync and backup recovery against your own node, then tests payments with Regtest coins.

## After a new SSH login

Log in as the same user and run `zcash-wallet-cli sync` and `zcash-wallet-cli balance`
from any directory. Your default profile is `~/.local/share/zovereign/wallet/profile/profile.json`.
If you use an absolute `XDG_DATA_HOME`, it is under `$XDG_DATA_HOME/zovereign/wallet/` instead.
If you chose a custom `--wallet-dir`, keep using that path, for example
`zcash-wallet-cli --wallet-dir "$HOME/restored-wallet" balance`. Use the same
path with `zcash-wallet-cli --wallet-dir "$HOME/restored-wallet" endpoint "$WALLET_ENDPOINT"` when changing its server.

If the shell can’t find `zcash-wallet-cli`, try `"$HOME/.local/bin/zcash-wallet-cli" --version`.
If the helper can’t be found, try `"$ZCASH_WALLET_DEV_BUNDLE/bin/node" --version`.
Check that your login file contains the exports from the CLI and helper install steps.

## Send and shield

Run `zcash-wallet-cli sync` and check the scanned balance. For a payment to one address, enter the recipient and an exact decimal amount in ZEC. Add `--memo` for a private text prompt. A single-recipient `zcash:ADDRESS?amount=...&memo=...` URI is also supported with an optional unpadded base64url memo. Indexed recipients and other URI parameters are rejected.

```sh
zcash-wallet-cli send "$RECIPIENT" 0.0125
zcash-wallet-cli send "$RECIPIENT" 0.0125 --memo
zcash-wallet-cli send "$PAYMENT_URI"
```

Look at **every output**, its receiver pool and amount, the change, fees, and expiry shown on your private terminal. Transparent recipients and amounts are public. Type `approve` to sign the exact proposal locally. Enter cancels and releases its locks. Payment approval always requires the terminal, including with `--yes` or `--json`. The final structured result includes the operation ID and the transaction IDs reported by the SDK. Submission and mining are separate events.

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

The CLI handles one unresolved payment at a time. Use `--request-id` with `send` or `shield` to give a single intent a stable identifier. After an interruption, use `resume` before creating another payment.

## Recovery and watch-only access

Start with an empty private directory for a second profile. Replace `$BIRTHDAY` with a block at or before the first relevant transaction. If the birthday is unknown, use `--full-scan` instead. A late birthday can omit older funds. The phrase flow supports account index zero and an empty BIP39 passphrase. The encryption passphrase is separate.

```sh
zcash-wallet-cli --wallet-dir "$HOME/restored-wallet" restore --birthday "$BIRTHDAY"
zcash-wallet-cli --wallet-dir "$HOME/view-wallet" watch --birthday "$BIRTHDAY"
zcash-wallet-cli --wallet-dir "$HOME/view-wallet" sync
```

For example, run `zcash-wallet-cli watch --birthday "$BIRTHDAY" --endpoint https://wallet.example:443` to use your own TLS endpoint. The CLI prompts privately for the phrase or **unified full viewing key**. The viewing key can reveal account activity and cannot authorize payments. Keep it private. The node receives the SDK's chain queries. Your recovery phrase and database key travel only through a local process pipe.

Wallet files live in `$XDG_DATA_HOME/zovereign/wallet` or `~/.local/share/zovereign/wallet`. The SDK encrypts the SQLite database and journal; Rust derives the key with Argon2id (64 MiB, three iterations, one lane, random 16-byte salt). A phrase-backed wallet also has `profile/recovery.age`, encrypted with the wallet passphrase using age's passphrase format. Back up the phrase or this file and its passphrase separately from the host. A watch-only profile can be recovered from its original viewing key.

```sh
zcash-wallet-cli --wallet-dir "$HOME/restored-wallet" restore \
  --backup /path/to/recovery.age --birthday "$BIRTHDAY"
```

During the first wallet use after a release upgrade, the CLI locks and copies the closed database, opens the copy with the previous and new helpers, compares the stored account, scan state and amounts, and switches the active directory only after a match. The previous database stays in the private profile. Do not operate both copies independently. Node-container replacement does not move wallet files.

<a id="test-a-source-build"></a>
<a id="send-and-receive-between-two-local-wallets"></a>
<a id="run-the-wallet-commands-by-hand-on-regtest"></a>

For automated and manual tests, see the [wallet test guide](testing/test-wallet.md) and the [interactive Regtest walkthrough](testing/test-wallet.md#run-the-wallet-commands-by-hand-on-regtest).
