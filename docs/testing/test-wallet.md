# Test the wallet on macOS and Linux

Run these steps from the **standalone wallet checkout on the computer you want to test**. For a Mac wallet, use a native Mac terminal. For a Linux wallet on a server, SSH into the server. If the checkout is already there, use it. Only the node host needs the mainnet chain.

Steps 1–3 prove the native wallet can sync and recover through your live node. Step 4 checks local storage and installation. Steps 5–6 use disposable coins to test payments automatically or by hand.

## 1. Build the native CLI and wallet helper

Open your `zcash-wallet-cli` checkout (for example, `cd ~/zcash-wallet-cli`) in the **wallet terminal** and keep it open. Use Git, a C compiler, stable Rust 1.89+, Node.js 22 with npm, Python 3, curl, shasum and tar. Check `node --version` and `npm --version` before building. If either is missing or Node is a different major, follow the [build prerequisites](../wallet.md#install-from-source).

| Wallet host | Native wallet | Extra tool for funded tests |
| --- | --- | --- |
| macOS | Apple Silicon or Intel, with the system `/usr/bin/perl`. On Apple Silicon, `uname -m` should print `arm64`. | Go. The test chain runs directly on the Mac. |
| Linux | AMD64 or ARM64 with glibc and `/usr/bin/flock`. | A local Docker engine accessible to this user. Check `docker info`. |

```sh
export ZCASH_WALLET_TEST_BINARY="$PWD/target/debug/zcash-wallet-cli"
WALLET_QA=$(mktemp -d "${TMPDIR:-/tmp}/zcash-wallet-qa.XXXXXXXX")
export ZCASH_WALLET_DEV_BUNDLE="$WALLET_QA/bundle"
export ZCASH_WALLET_TEST_BUNDLE="$ZCASH_WALLET_DEV_BUNDLE"

(
  set -eu
  case "$(uname -s)/$(uname -m)" in
    Darwin/arm64) platform=darwin-arm64 ;;
    Darwin/x86_64) platform=darwin-amd64 ;;
    Linux/aarch64|Linux/arm64) platform=linux-arm64 ;;
    Linux/x86_64) platform=linux-amd64 ;;
    *) echo "Unsupported wallet platform" >&2; exit 1 ;;
  esac
  env -u ZCASH_WALLET_RELEASE_VERSION cargo build --locked --bin zcash-wallet-cli --target-dir target
  sh scripts/build-wallet-helper.sh "$platform" dev "$WALLET_QA"
  mkdir "$ZCASH_WALLET_TEST_BUNDLE"
  tar -xzf "$WALLET_QA/zcash-wallet-helper-dev-$platform.tar.gz" -C "$ZCASH_WALLET_TEST_BUNDLE"
  "$ZCASH_WALLET_TEST_BUNDLE/bin/node" --version
  "$ZCASH_WALLET_TEST_BINARY" --help
)
```

**Pass when** the helper prints `v22.23.4` and the CLI lists `init`, `sync`, `send` and `restore`. The build checks the pinned SDK’s NU7 activation boundaries. [SDK correction](https://github.com/zcashlabs/zcashjs/pull/41)

## 2. Reach your own mainnet node

On a CLI-managed node, run `zovereign health` on the node host and wait for `ready: true`. To verify a Ztreamer deployment, query the running container (replace `zovereign` if you gave it a different name):

```sh
docker exec zovereign grpcurl -plaintext 127.0.0.1:9067 \
  cash.z.wallet.sdk.rpc.CompactTxStreamer/GetLightdInfo
```

Look for `"vendor": "Ztreamer"` and `"chainName": "main"`. This command uses the **container's** port. For a second test instance, use that container and its internal port. For the wallet itself, use the port reachable **from the wallet computer**:

- **Wallet on the node host:** In the wallet terminal, run `export WALLET_ENDPOINT=http://127.0.0.1:9067`, substituting the published host port if different.
- **Node on another computer:** For the scripted probe, set `export WALLET_ENDPOINT=ssh://alice@my-node/9067`, substituting your SSH login and the wallet port on the server. The CLI opens the tunnel for each online command.

```sh
"$ZCASH_WALLET_TEST_BINARY" --json --wallet-dir "$WALLET_QA/probe" probe "$WALLET_ENDPOINT"
```

**Pass when** the wallet reports `"chain":"main"` and a recent `height`. If a second Ztreamer listens only inside a shared Linux container network, start its host loopback relay and use the relay port as the SSH destination. For a connection error, check the published host port and tunnel as described in the [connection guide](../wallet.md#first-use). If the shell says `Command '' not found`, return to the wallet terminal from step 1; a new shell needs the binary and bundle exports again.

## 3. Sync and restore a Mac or Linux wallet on mainnet

In the wallet terminal, use the endpoint that passed step 2.

```sh
ZCASH_WALLET_TEST_ENDPOINT="${WALLET_ENDPOINT:?Set and verify the endpoint in step 2}" \
  python3 tests/wallet_cli_linux.py WalletCLI.test_new_account_and_recovery -v
```

**Pass when** the named test shows `ok`, followed by `Ran 1 test` and `OK`. It creates a temporary unfunded wallet, syncs through your node, restores its encrypted backup, syncs again and compares the receiving addresses. The historical `_linux.py` filename also runs the native Mac CLI. If `init` reports `TRANSPORT_ERROR`, verify the node and wallet port and repeat the step 2 probe.

**Test guided setup yourself.** Use a fresh disposable profile. On Linux with a local node choose **This computer**. On a Mac using a remote node choose **A server over SSH** and enter your server login. Either connection works on either platform.

```sh
wallet() { "$ZCASH_WALLET_TEST_BINARY" --wallet-dir "$WALLET_QA/manual-wallet" "$@"; }
wallet
```

Choose **Create a wallet**, answer the three numbered backup prompts from your written phrase, and check that the shielded address appears before the scan finishes. Close the terminal or exit the command, then use the same binary and wallet directory again:

```sh
wallet
wallet receive
wallet sync
```

Check that the address matches, the summary includes your scan and balance, and the node connection is remembered. If you open a new terminal, restore the variables and shell function above using the same paths. For a restore rehearsal, use a separate empty `--wallet-dir`, choose **Restore a wallet**, and enter the disposable wallet’s backup and approximate creation date. On mainnet, a full historical scan can take much longer. The automated Regtest in step 5 covers full-scan restoration, connection retry and interruption after wallet creation.

## 4. Check encrypted storage and installation

```sh
python3 tests/wallet_helper_linux.py -v
python3 tests/wallet_cli_linux.py \
  WalletCLI.test_encrypted_backup_restore_and_reopen \
  WalletCLI.test_viewing_key_cannot_sign \
  WalletCLI.test_switch_saved_endpoint_preserves_existing_profile -v
python3 tests/test_cli_installer.py -v
```

**Pass when** each suite ends in `OK`. The tests reject a second database writer, reopen after a forced exit, reject a wrong key, restore an encrypted backup, refuse a watch-only payment, and switch a saved endpoint while preserving the profile. Installer fixtures check platform selection and release asset verification. The production signed-release test normally skips in a local checkout.

<a id="send-and-receive-between-two-local-wallets"></a>

## 5. Test funded payments and recovery on Regtest

Run the automated suite in the wallet terminal. On Linux, Docker runs the test chain. On macOS, Go builds the fixture and the chain runs locally. To match CI on a Mac with Go installed, run `export GOTOOLCHAIN=go1.27.3` in this terminal before starting. If an existing test chain occupies the default ports on your Mac, set `export ZCASH_WALLET_TEST_PORT_OFFSET=1000`.

The suite exercises the real wallet CLI against a pinned lightwalletd Regtest fixture. A pass here verifies payments with test coins. Steps 2–3 verify the connection to your live Ztreamer node and do not spend mainnet funds.

```sh
sh scripts/test-wallet-payments.sh
```

| Wallet action | What the suite verifies |
| --- | --- |
| Receive a shielded payment | Bob requests 0.002 ZEC. An independent decoder reads the terminal QR and compares it to the printed link. Alice approves that link and Bob receives exactly 0.002 ZEC after mining and syncing. |
| Spend the received funds | The recipient sends some funds back. Both wallets record each transfer once, with the same transaction ID and mined height and the correct balance change. |
| Recover a funded wallet | Two fresh profiles restore the same encrypted backup. One scans from the original birthday and one performs a full scan. Each must recover the same address, remaining balance and both mined transaction IDs. |
| Review and validate a send | The suite compares the approval screen for a pasted shielded address and its decoded QR link, checks the fee and total against both wallets, and checks the public-address warning, memo, cancellation and invalid requests. |
| Shield and recover interrupted payments | Transparent funds are shielded, an unsigned proposal is abandoned after interruption, and an explicit retry submits the original bytes after a lost reply. The suite also checks the receipt after a chain reorganization. |
| Resume an interrupted sync | Two copies of one funded wallet sync to the same target. The test presses Ctrl+C after a new checkpoint, reopens the interrupted wallet, and compares its resume height and final balance with the uninterrupted run. Look for `Passed Ctrl+C sync recovery`. |

**Pass when** both recovery lines (`--birthday` and `--full-scan`) appear, followed by `Passed two-wallet send and receive` and `Passed chain reorganization`. The suite also sends equal amounts to shielded and transparent addresses for the same recipient and checks both history labels and the separate balances. Look for `Passed shielded and transparent receipt labels and separate spendable balance`. For payment approval specifically, look for `Passed shielded approval` and `Passed transparent approval`. Wait for the script to exit successfully.

<a id="run-the-wallet-commands-by-hand-on-regtest"></a>

## 6. Use two wallets by hand on Regtest

To repeat the payment flow yourself, start a fresh interactive chain in the wallet terminal.

```sh
sh scripts/test-wallet-payments.sh --interactive
```

Wait for the `wallet-regtest>` prompt. The shell contains the real CLI, a helper configured for this Regtest, and two empty wallet directories. Run the following wallet commands one at a time in that shell. All coins, profiles and backups in the shell are disposable. Use test passphrases and phrases only.

**1. Check the network and create two wallets.** The functions below call the CLI with the corresponding profile. The last function extracts an address from its JSON output.

```bash
set -o pipefail
alice() { zcash-wallet-cli --json --wallet-dir "$ALICE" "$@"; }
bob() { zcash-wallet-cli --json --wallet-dir "$BOB" "$@"; }
chain() { ths --name "$REGTEST_NAME" "$@"; }
address_of() { "$@" | python3 -c 'import json,sys; print(json.load(sys.stdin)["address"])'; }

chain status
alice init --endpoint "$ENDPOINT"
BIRTHDAY=$(bob init --endpoint "$ENDPOINT" | python3 -c 'import json,sys; print(json.load(sys.stdin)["birthday"])')
echo "Bob's birthday height: $BIRTHDAY"
A=$(address_of alice address)
B=$(address_of bob address)
test "$A" != "$B" && echo "Two distinct receiving addresses"
```

`chain status` must show `network=regtest`. The current CLI has a hardcoded “Connected to mainnet” message during initialization, including when driven by this Regtest-only helper. Check that Bob’s birthday height printed as a number. The shell keeps it for the restore test. During each wallet’s setup, write down its 24 words in order and enter the three requested words from that backup.

**2. Fund Alice, then check both balances.**

```bash
chain faucet "$A" --amount 0.05
chain mine 5 && chain wait
alice sync
bob sync
alice balance
bob balance
```

Manual mining is enabled. If the faucet prints a txid and then reports `pending (broadcast)`, run the mine command next. Avoid requesting a second payment. Expect Alice to hold 5,000,000 zatoshis and Bob to hold zero. Mining before syncing moves the chain past both wallets' birthdays. An unavailable amount differs from a confirmed zero.

**3. Request exactly 0.002 ZEC, check cancellation, then pay Bob.**

In the same Regtest shell, show Bob's shielded address and QR, then capture the plain link. Compare the address with `$B`.

```bash
zcash-wallet-cli --wallet-dir "$BOB" receive
zcash-wallet-cli --wallet-dir "$BOB" receive --amount 0.002
REQUEST=$(zcash-wallet-cli --wallet-dir "$BOB" receive --amount 0.002)
test "$REQUEST" = "zcash:$B?amount=0.002" && echo "Request matches Bob and the amount"
```

```bash
alice send "$REQUEST"
```

Before answering, read the screen. Check Bob’s full shielded address, the 0.002 ZEC he will receive, the network fee and the total leaving Alice’s wallet. The shielded address and payment amount are hidden on the blockchain. Press Enter to cancel. Compare with a pasted address and memo:

```bash
alice send "$B" 0.002 --memo
```

Enter `regtest coffee` at the private memo prompt. Check that the review includes the memo and the same payment details as the link. Press Enter to cancel.

Try a transparent recipient using Bob’s disposable public address:

```bash
BOB_PUBLIC=$(address_of bob address --transparent)
alice send "$BOB_PUBLIC" 0.002
```

Check that the screen labels the recipient public and says the address and amount will be public on the blockchain. Press Enter to cancel this payment too. For the next command, approve the original shielded request by typing `approve`. Save the operation ID shown in the result.

```bash
alice send "$REQUEST"
chain mine 5 && chain wait
alice sync
bob sync
alice balance
bob balance
alice history
bob history
read -rp "Alice's send operation ID: " SEND_ID
alice resume "$SEND_ID"
```

Bob should have 200,000 zatoshis. Alice's balance should have fallen by exactly 200,000 zatoshis plus the reviewed fee. Find one entry with the same txid and mined height in each history. The receipt from `resume` should say `mined`.

**Optional phone compatibility check.** In a separate mainnet wallet terminal, run `zcash-wallet-cli receive --amount 0.002` and scan its QR with a wallet that supports ZIP 321. Match the displayed recipient and amount to the CLI, then cancel before approval.

To check the terminal reports after the transfer, run `zcash-wallet-cli --wallet-dir "$BOB" balance` and `zcash-wallet-cli --wallet-dir "$ALICE" history`. Compare the received amount, transaction ID, mined height and outgoing fee with the payment you approved.

**4. Spend the received funds.**

```bash
bob send "$A" 0.0005 --memo
chain mine 5 && chain wait
bob sync
alice sync
bob balance
alice balance
```

Enter `return payment` as the memo and approve the send. Alice should gain 50,000 zatoshis, and Bob should spend 50,000 plus his reviewed fee. A second invocation of `bob balance` reopens the wallet.

In a private terminal, compare the default and detailed histories for the same transaction:

```bash
zcash-wallet-cli --wallet-dir "$BOB" history
zcash-wallet-cli --wallet-dir "$BOB" history --memos
zcash-wallet-cli --wallet-dir "$ALICE" history --memos
```

The default report shows `Memo available`. The detailed reports show `return payment` under the same txid, marked sent for Bob and received for Alice.

**5. Receive transparent funds and shield them.**

```bash
T=$(address_of alice address --transparent)
chain faucet "$T" --amount 0.01
chain mine 5 && chain wait
alice sync
alice balance
alice shield
chain mine 5 && chain wait
alice sync
alice balance
alice history
```

Before shielding, verify that the transparent balance increased by 1,000,000 zatoshis. Approve the shielding proposal. After mining and syncing, the eligible transparent balance should be zero and the shielded balance should reflect the transfer less its fee.

**6. Restore Bob and check failure handling.**

```bash
recovered() { zcash-wallet-cli --json --wallet-dir "$PWD/recovered-bob" "$@"; }
recovered restore --endpoint "$ENDPOINT" --birthday "$BIRTHDAY" --backup "$BOB/profile/recovery.age"
recovered sync
test "$(address_of recovered address)" = "$B" && echo "Recovered Bob's address"
recovered balance
recovered history
```

Choose a passphrase for the restored wallet. At the original backup passphrase prompt, enter the passphrase chosen during `bob init`. To also test an unknown birthday, repeat the restore in a different empty wallet directory with `--full-scan` in place of `--birthday "$BIRTHDAY"`, then sync and compare the same results. Expect the same remaining balance and both txids after the scan. For negative tests, try `bob balance` with a wrong passphrase, then `bob send "$A" 1` with the correct passphrase. Both should fail; a subsequent sync and balance should show the original funds. Type `exit` to stop the chain and discard the test profiles. The automated suite separately exercises lost submission replies, exact-byte retries and chain reorganizations.

## Additional wallet checks

For an independent mainnet balance comparison, sync an independent wallet for a test account. This optional script calls the SDK directly and needs an HTTP(S) URL. On the node host, use `http://127.0.0.1:9067`. For a server over SSH, run `ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:29069:127.0.0.1:9067 alice@my-node` in a second terminal, substitute the server login and wallet port, and set `WALLET_ENDPOINT=http://127.0.0.1:29069` in the test terminal. Record its fully scanned mainnet height, display block hash and total zatoshis. Use that account's original birthday and supply its viewing key at the hidden prompt. The following test scans to that exact block, closes the helper, reads the balance from a fresh process, and checks both totals.

```sh
python3 tests/wallet_sync_acceptance.py --bundle "$ZCASH_WALLET_TEST_BUNDLE" \
  --endpoint "$WALLET_ENDPOINT" --birthday "$BIRTHDAY" \
  --height "$HEIGHT" --hash "$BLOCK_HASH" --expected-zat "$TOTAL_ZAT"
```

On 2026-11-27 a Linux ARM64 run scanned the public ZIP 316 test account from block 3,617,351 through 3,617,366, reopened it in a fresh helper process, and matched the independent wallet at block hash `0000000000f4bfa8712da9fcf53b6165ad081c091c5a132f1892e21ec3e16990`. Both reported zero zatoshis. This fixture exercises scan and reopen. An independent mainnet comparison of nonzero amounts requires a funded account. [Independent reference wallet revision](https://github.com/zcash/zcash-devtool/tree/9311181c2f5f1822775872f483e40bb0161e56bb)

To exercise a wallet database upgrade on either platform, build two test versions in a separate Cargo target directory. The test verifies that a failed unlock preserves the working database and that a successful upgrade reopens a private copy with the same balance.

```bash
(
  set -e
  stage=$(mktemp -d)
  export CARGO_TARGET_DIR="$stage/target"
  for version in 0.0.1 0.0.2; do
    ZCASH_WALLET_RELEASE_VERSION="$version" cargo build --locked --bin zcash-wallet-cli
    cp "$CARGO_TARGET_DIR/debug/zcash-wallet-cli" "$stage/wallet-cli-$version"
  done
  export ZCASH_WALLET_TEST_PREVIOUS="$stage/wallet-cli-0.0.1"
  export ZCASH_WALLET_TEST_NEXT="$stage/wallet-cli-0.0.2"
  python3 tests/test_wallet_update.py -v
  python3 tests/wallet_cli_linux.py WalletCLI.test_upgrade_reopens_private_copy -v
)
```

The update fixture requires OpenSSL on the test host and uses two native CLI builds and a local test signing key. It checks discovery, activation and failed verification without touching your installed wallet. The release workflow also verifies the finished pair against the official release signature before publication.

For a manual Regtest confirmation check, send a small payment from Alice to Bob. Mine one block, run `alice sync` and `bob sync`, then check both balances. Repeat one block at a time. Compare the pending receipt and change with `--json balance` at each height. When the count reaches three, compare the spendable amount with the SDK. A receipt can still show as pending until the next block. Mining more blocks alone does not increase the amount received.
