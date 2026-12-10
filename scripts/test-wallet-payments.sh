#!/bin/sh
# Install disposable Regtest tools in a temporary directory and run the funded suite on loopback.
set -eu
mode=automated
if [ "$#" -ne 0 ]; then
    [ "$#" -eq 1 ] && [ "$1" = "--interactive" ] || { echo "Usage: $0 [--interactive]" >&2; exit 2; }
    [ -t 0 ] && [ -t 1 ] || { echo "Interactive wallet testing needs a terminal." >&2; exit 2; }
    mode=interactive
    set -- -it
fi
root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
: "${ZCASH_WALLET_TEST_BUNDLE:?Set this to an extracted native wallet helper bundle}"
cli=${ZCASH_WALLET_TEST_BINARY:-$root/target/debug/zcash-wallet-cli}
[ -x "$cli" ] || { echo "Missing CLI: $cli" >&2; exit 1; }
bundle=$(cd "$ZCASH_WALLET_TEST_BUNDLE" && pwd)
[ -x "$bundle/bin/node" ] && [ -s "$bundle/dist/service.js" ] || {
    echo "Incomplete wallet helper in $bundle. Extract the built wallet archive before running this test." >&2
    exit 1
}
if [ "$mode" = automated ]; then
    ZCASH_WALLET_TEST_BUNDLE="$bundle" "$bundle/bin/node" --test "$root/tests/wallet_reports.mjs"
fi
bin_dir=$(cd "$(dirname "$cli")" && pwd)
case "$(uname -s)/$(uname -m)" in
    Linux/x86_64|Linux/amd64) target=x86_64-unknown-linux-gnu; platform=linux/amd64
        launcher_hash=5007e257683f71a91190bf2def01662f16e11254cfcf3974d3e736272c9bf33e
        runtime_hash=7c8e7911a50e499ab70d1f0071877cca77b8274afa5b3011d04f6c6efa3bd1b8 ;;
    Linux/aarch64|Linux/arm64) target=aarch64-unknown-linux-gnu; platform=linux/arm64
        launcher_hash=2f8dc99d82d113faee7c7921c485032e661e9702a67d5f23a8a2cd33212876a7
        runtime_hash=85cfd1dd7a254f6c42d707855efee47c3f6c135d328b96f8dfd17756dc0e4c9e ;;
    Darwin/x86_64) target=x86_64-apple-darwin
        launcher_hash=42427ef1c8b33dfd0d90e12a27aee3a5634396f8c26a82938e23af5dd8e9218f
        runtime_hash=0d13d9f530f6e82fbb6763644f21fee36adb346f99ae5dffb3d725a095a255e6 ;;
    Darwin/arm64) target=aarch64-apple-darwin
        launcher_hash=95f2ec3b62366bd93b0ff2ac7373f94856e3fbdc8f10d1e8c3011a519af2da54
        runtime_hash=de139c4fceefd1d0bf12e055b78509b53f97fd0267382a73529309b0bef867ff ;;
    *) echo 'Use an AMD64 or ARM64 macOS or Linux host.' >&2; exit 1 ;;
esac
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
if [ "$mode" = automated ]; then
    cargo build --locked --example decode_terminal_qr --manifest-path "$root/Cargo.toml" --target-dir "$root/target"
    cp "$root/target/debug/examples/decode_terminal_qr" "$stage/decode_terminal_qr"
    for version in 0.0.1 0.0.2; do
        ZCASH_WALLET_RELEASE_VERSION="$version" cargo build --locked --bin zcash-wallet-cli \
            --manifest-path "$root/Cargo.toml" --target-dir "$root/target/update-fixtures"
        cp "$root/target/update-fixtures/debug/zcash-wallet-cli" "$root/target/update-fixtures/wallet-cli-$version"
        cp "$root/target/update-fixtures/wallet-cli-$version" "$stage/wallet-cli-$version"
    done
fi
for component in ths ths-runtime; do
    archive="$component-$target.tar.gz"
    expected=$launcher_hash
    [ "$component" = ths ] || expected=$runtime_hash
    curl -fsSL --proto '=https' --proto-redir '=https' \
        "https://github.com/zcashlabs/thus-spoke-zakura/releases/download/v0.5.0/$archive" -o "$stage/$archive"
    actual=$(shasum -a 256 "$stage/$archive")
    [ "${actual%% *}" = "$expected" ] || { echo "Checksum mismatch for $component" >&2; exit 1; }
    tar -xzf "$stage/$archive" -C "$stage"
done
# Fetch only the pinned node-side test fixture. The wallet build and installation never use it.
node_src="$stage/node-fixture"
revision=51c0dd8835a768c3b8c5688b4011c1efd81a1360
git init -q "$node_src"
git -C "$node_src" fetch -q --depth 1 https://github.com/zcashlabs/zovereign.git "$revision"
git -C "$node_src" checkout -q --detach "$revision"
# Funded Regtest uses the pinned lightwalletd fixture for its scan-start behavior.
if [ "$(uname -s)" = Darwin ]; then
    # Run the wallet and node natively on macOS runners, which have no Docker engine.
    revision=e7436d2adb9ab5828eb8a27de534e16218841fc2
    curl -fsSL --proto '=https' --proto-redir '=https' \
        "https://codeload.github.com/zcash/lightwalletd/tar.gz/$revision" -o "$stage/source.tar.gz"
    actual=$(shasum -a 256 "$stage/source.tar.gz")
    [ "${actual%% *}" = 96e6e788a4edd618e1b17cc2de8c5ce614a1fea498e7889e86b87d354eb89f7d ] || {
        echo 'Checksum mismatch for lightwalletd source' >&2; exit 1
    }
    mkdir "$stage/lightwalletd"
    tar -xzf "$stage/source.tar.gz" --strip-components=1 -C "$stage/lightwalletd"
    (
        cd "$stage/lightwalletd"
        git apply "$node_src/docker/lightwalletd/server.patch" "$node_src/docker/lightwalletd/scan-start.patch"
        cp "$node_src"/docker/lightwalletd/*.go cmd/
        CGO_ENABLED=0 go build -mod=readonly -trimpath -buildvcs=false -o "$stage/ths-runtime/bin/lightwalletd" .
    )
    ZCASH_WALLET_TEST_QR_DECODER="$stage/decode_terminal_qr" ZCASH_WALLET_TEST_MODE="$mode" \
        ZCASH_WALLET_TEST_BINARY="$bin_dir/$(basename "$cli")" ZCASH_WALLET_TEST_BUNDLE="$bundle" \
        THS_BINARY="$stage/ths" THS_RUNTIME_DIR="$stage/ths-runtime" \
        "$bundle/bin/node" "$root/tests/wallet_payments_regtest.mjs"
    exit 0
fi
docker build --platform "$platform" --target wallet-test-binary \
    --output "type=local,dest=$stage/wallet-runtime" "$node_src"
mv "$stage/wallet-runtime/lightwalletd" "$stage/ths-runtime/bin/lightwalletd"
# This Regtest node waits for seed DNS before starting its RPC service. Keep all seed traffic local.
docker run --rm "$@" --network none \
    --add-host dnsseed.testnet.z.cash:127.0.0.2 --add-host testnet.seeder.zfnd.org:127.0.0.2 \
    --add-host testnet.seeder.shieldedinfra.net:127.0.0.2 \
    --mount "type=bind,src=$bin_dir/$(basename "$cli"),dst=/test/zcash-wallet-cli,readonly" \
    --mount "type=bind,src=$root/tests,dst=/tests,readonly" \
    --mount "type=bind,src=$bundle,dst=/bundle,readonly" \
    --mount "type=bind,src=$stage,dst=/tools,readonly" \
    -e ZCASH_WALLET_TEST_MODE="$mode" -e ZCASH_WALLET_TEST_BINARY=/test/zcash-wallet-cli -e ZCASH_WALLET_TEST_BUNDLE=/bundle \
    -e ZCASH_WALLET_TEST_QR_DECODER=/tools/decode_terminal_qr -e THS_BINARY=/tools/ths -e THS_RUNTIME_DIR=/tools/ths-runtime \
    python:3.13-slim-trixie@sha256:7249d5587b78209a006dc4a3b5340678f84ea729239193aa559962cd8c1fce50 \
    /bundle/bin/node /tests/wallet_payments_regtest.mjs
