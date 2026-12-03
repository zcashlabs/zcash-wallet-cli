# Zcash Wallet CLI

> [!WARNING]
> This wallet is currently for testing only. Use disposable wallets and test funds until a production-ready release is available.

Create, restore and use a shielded Zcash wallet on macOS or Linux. The wallet keeps its keys and encrypted database on your computer. To sync and send, it connects to a server that speaks the Zcash lightwallet gRPC protocol. You can use your own Zovereign endpoint or supply a compatible server URL.

## Install from source

Use stable Rust (1.89 or later), a C compiler and Node.js 22 with npm. The helper supports Apple Silicon and Intel Macs, and glibc Linux on AMD64 or ARM64.

```sh
git clone https://github.com/zcashlabs/zcash-wallet-cli.git
cd zcash-wallet-cli
cargo install --locked --path crates/zcash-wallet-cli --root "$HOME/.local"
export PATH="$HOME/.local/bin:$PATH"
zcash-wallet-cli --version
```

Build the SDK helper once using the [helper setup instructions](docs/wallet.md#install-the-wallet-helper). Keep the PATH and helper exports in your shell login file for future sessions.

## Use the wallet

On a computer running a Zovereign node, the default endpoint is `http://127.0.0.1:9067`. For a remote server, use its HTTPS endpoint or an [SSH tunnel](docs/wallet.md#connect-to-a-node-on-another-computer).

```sh
zcash-wallet-cli probe http://127.0.0.1:9067
zcash-wallet-cli init --endpoint http://127.0.0.1:9067
zcash-wallet-cli sync
zcash-wallet-cli address
zcash-wallet-cli balance
```

Run `init` only for a new wallet, in a private terminal. Write down the recovery words and birthday height when prompted. If you used `zovereign wallet`, use the same login and `--wallet-dir` as before, then run `zcash-wallet-cli balance` to reopen your existing profile. The default remains `~/.local/share/zovereign/wallet` or `$XDG_DATA_HOME/zovereign/wallet`.

[Payments, recovery and watch-only accounts](docs/wallet.md#send-and-shield) · [Test on macOS and Linux](docs/testing/test-wallet.md)

## How the connection works

The bundled SDK reads compact blocks from the server, scans them locally and submits signed transactions. The wallet installation contains the CLI, Node.js and the SDK helper. Only the optional funded Regtest suite starts a disposable node and lightwalletd. To operate your own mainnet endpoint, follow the [Zovereign node guide](https://github.com/zcashlabs/zovereign).
