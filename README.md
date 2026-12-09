# Zcash Wallet CLI

> [!WARNING]
> This wallet is currently for testing only. Use disposable wallets and test funds until a production-ready release is available.

Run a shielded Zcash wallet on macOS or Linux. Your keys and encrypted wallet database stay on the computer running the wallet. You can use Zovereign on that computer, connect to your own node on another machine, or use a compatible mainnet wallet server. Only a machine hosting a full node needs the full chain storage.

## Install from source

Start on the computer where you want to keep the wallet. The [wallet setup guide](docs/wallet.md#install-from-source) walks you through installing the standalone CLI and its helper on Apple Silicon, Intel Macs, and glibc Linux AMD64 or ARM64.

## Use the wallet

After installing, open a private terminal on the computer where you want to keep the wallet and run:

```sh
zcash-wallet-cli
```

Choose **Create a wallet** or **Restore a wallet**. The CLI checks your saved node connection, or helps you connect to a local node or a server over SSH. Back up your recovery words when prompted. Your shielded receiving address appears and the wallet starts scanning for payments.

Run the same command again to see your address, scan status, and spendable balance. To resume an interrupted scan, run `zcash-wallet-cli sync`. [Guided setup and connection options](docs/wallet.md#first-use)

To request a specific amount, run `zcash-wallet-cli receive --amount 0.002` and share the link or terminal QR. [Request a payment](docs/wallet.md#request-a-payment)

[Send and shield](docs/wallet.md#send-and-shield) · [Recover by date or height](docs/wallet.md#recovery-and-watch-only-access) · [Update a signed installation](docs/wallet.md#update-a-signed-installation) · [Test the wallet on macOS or Linux](docs/testing/test-wallet.md) · [Set up a Zovereign node](https://github.com/zcashlabs/zovereign#run-a-node-and-local-wallet)
