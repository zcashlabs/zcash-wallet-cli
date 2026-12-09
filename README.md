# Zcash Wallet CLI

> [!WARNING]
> This wallet is currently for testing only. Use disposable wallets and test funds until a production-ready release is available.

Run a shielded Zcash wallet on macOS or Linux. Your keys and encrypted wallet database stay on the computer running the wallet. You can use Zovereign on that computer, connect to your own node on another machine, or use a compatible mainnet wallet server. Only a machine hosting a full node needs the full chain storage.

## Install from source

Start on the computer where you want to keep the wallet. The [wallet setup guide](docs/wallet.md#install-from-source) walks you through installing the standalone CLI and its helper on Apple Silicon, Intel Macs, and glibc Linux AMD64 or ARM64.

## Use the wallet

1. Choose the address for [a node on this computer](docs/wallet.md#choose-your-endpoint) or [a node on another computer](docs/wallet.md#connect-to-a-node-on-another-computer). The guide sets `WALLET_ENDPOINT` for your terminal.
2. Verify that address, then create a disposable wallet in a private terminal. Save its recovery words and birthday height. If you already have a wallet, go straight to sync.

   ```sh
   zcash-wallet-cli --json probe "$WALLET_ENDPOINT"
   zcash-wallet-cli init --endpoint "$WALLET_ENDPOINT"
   ```

3. Sync, display your receiving address and check your balance.

   ```sh
   zcash-wallet-cli sync
   zcash-wallet-cli receive
   zcash-wallet-cli balance
   ```

To request a specific amount, run `zcash-wallet-cli receive --amount 0.002` and share the link or terminal QR. [Request a payment](docs/wallet.md#request-a-payment)

[Send and shield](docs/wallet.md#send-and-shield) · [Recover by date or height](docs/wallet.md#recovery-and-watch-only-access) · [Test the wallet on macOS or Linux](docs/testing/test-wallet.md) · [Set up a Zovereign node](https://github.com/zcashlabs/zovereign#run-a-node-and-local-wallet)

[Update a signed installation](docs/wallet.md#update-a-signed-installation)
