"""Exercise the public update commands with native binaries and a local signed release."""
import hashlib
import io
import json
import os
import platform
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import unittest

from cli_test_support import PLATFORMS, ReleaseFixture


@unittest.skipUnless(os.environ.get("ZCASH_WALLET_TEST_PREVIOUS") and os.environ.get("ZCASH_WALLET_TEST_NEXT"),
                     "requires release-mode fixture versions 0.0.1 and 0.0.2")
class Update(ReleaseFixture):
    def setUp(self):
        super().setUp()
        self.bin.parent.mkdir(parents=True)
        shutil.copy2(os.environ["ZCASH_WALLET_TEST_PREVIOUS"], self.bin)
        self.env["PATH"] += os.pathsep + os.environ["PATH"]
        self.tag = self.env["TAG"] = "v0.0.2"
        system, arch = platform.system(), platform.machine()
        if system == "Linux" and arch == "arm64":
            arch = "aarch64"
        self.env.update(OS_NAME=system, ARCH=arch)
        target = PLATFORMS[system, arch]
        self.name = f"zcash-wallet-cli-{self.tag}-{target}"
        self.archive = self.assets / f"zcash-wallet-helper-{self.tag}-{target}.tar.gz"
        self.wallet = self.home / "test-wallet"
        shutil.copy2(os.environ["ZCASH_WALLET_TEST_NEXT"], self.assets / self.name)
        self.key = self.root / "test-private.pem"
        self.pub = self.root / "test-public.pem"
        subprocess.run(["openssl", "genrsa", "-out", self.key, "2048"], check=True, capture_output=True)
        subprocess.run(["openssl","rsa","-in",self.key,"-pubout","-out",self.pub], check=True, capture_output=True)
        self.env["TEST_RELEASE_PUBLIC_KEY"] = str(self.pub)
        # Test trust root; production pins the release workflow's Fulcio certificate in install-cli.sh.
        self.tool("cosign", f"#!{sys.executable}\n" + """
import os, subprocess, sys
args = sys.argv[1:]
assert args[:2] == ['verify-blob','--bundle']
assert args[3:-1] == ['--certificate-identity',os.environ['REPO']+'/.github/workflows/release.yml@refs/heads/main',
                      '--certificate-oidc-issuer','https://token.actions.githubusercontent.com']
subprocess.run(['openssl','dgst','-sha256','-verify',os.environ['TEST_RELEASE_PUBLIC_KEY'],
                '-signature',args[2],args[-1]],check=True)
""")
        self.package(self.tag)

    def package(self, tag, helper=None):
        with tarfile.open(self.archive, "w:gz") as tar:
            files = [("VERSION", tag.encode()), ("bin/node", b"#!/bin/sh\necho v22.23.4\n"),
                               ("dist/service.js", b"stub"), ("dist/payment-helper.js", b"stub"),
                               ("dist/helper.js", b"stub")]
            if helper:
                # Use the real Regtest helper for reopen tests. Only this fixture binds Regtest.
                files = [(name, (helper / name).read_bytes() if name in ("bin/node", "dist/helper.js", "dist/payment-helper.js") else data)
                         for name, data in files]
                files.append(("package.json", b'{"type":"module"}'))
            for path, data in files:
                info = tarfile.TarInfo(path)
                info.size, info.mode = len(data), 0o755
                tar.addfile(info, io.BytesIO(data))
            info = tarfile.TarInfo("node_modules/")
            info.type = tarfile.DIRTYPE
            tar.addfile(info)
        self.manifest.write_text("".join(f"{hashlib.sha256(path.read_bytes()).hexdigest()}  {path.name}\n"
                                         for path in [self.archive, self.assets / self.name]))
        subprocess.run(["openssl","dgst","-sha256","-sign",self.key,"-out",self.bundle,self.manifest], check=True)

    def update(self, *args, ok=True):
        result = subprocess.run([self.bin, "--json","--wallet-dir",self.wallet,"update",*args],
                                env=self.env, capture_output=True, text=True)
        self.assertEqual(result.returncode == 0, ok, result.stderr + result.stdout)
        return json.loads(result.stdout)

    def test_discovery_and_atomic_pair(self):
        self.assertEqual(self.update("--search"), self.update("--check"))
        self.assertFalse(self.wallet.exists())
        self.assertFalse(self.bin.is_symlink())
        self.assertEqual(self.update("--search")["available_helper"], self.tag)
        self.assertEqual(self.update()["installed_cli"], self.tag)
        self.assertTrue(self.bin.is_symlink())
        for flags in [[], ["--search"]]:
            self.assertEqual(self.update(*flags)["status"], "Wallet is up to date")
        self.assertFalse(self.wallet.exists())

    def test_retry_after_verified_pair_was_staged(self):
        self.update()
        # Model interruption before the one atomic activation rename.
        self.bin.unlink()
        shutil.copy2(os.environ["ZCASH_WALLET_TEST_PREVIOUS"], self.bin)
        self.assertEqual(self.update("--check")["installed_cli"], "v0.0.1")
        self.assertEqual(self.update()["installed_helper"], self.tag)
        self.assertEqual(self.update("--check")["status"], "Wallet is up to date")

    @unittest.skipUnless(os.environ.get("UPDATE_REGTEST_ENDPOINT"), "run inside funded Regtest")
    def test_reopen_and_sync_across_update(self):
        from wallet_cli_linux import WalletCLI
        endpoint = os.environ["UPDATE_REGTEST_ENDPOINT"]
        helper = Path(os.environ["UPDATE_REGTEST_HELPER"])
        self.wallet.mkdir(mode=0o700)
        old = self.wallet / "bundles/0.0.1"
        old.mkdir(parents=True)
        (old / "VERSION").write_text("v0.0.1")
        for name in ("bin", "dist", "package.json"):
            (old / name).symlink_to(helper / name)
        driver = WalletCLI()
        driver.root, driver.binary = self.wallet.parent, self.bin
        password = "Disposable update passphrase"
        def read(*args):
            return driver.run_wallet(self.wallet.name, args, [("Wallet encryption passphrase: ", password)])
        driver.run_wallet(self.wallet.name, ["restore", "--endpoint", endpoint, "--full-scan"], [
            ("Wallet encryption passphrase: ", password), ("Confirm wallet encryption passphrase: ", password),
            ("English recovery phrase: ", "abandon " * 23 + "art")])
        def snapshot():
            sync = read("sync")
            return (sync["target"], sync["balance"]["amounts"], read("address"),
                    [(item["txid"], item["balanceDelta"]) for item in read("history")["items"]])
        before = snapshot()
        self.assertGreater(int(before[1]["total"]), 0)
        files = [self.wallet / "profile/recovery.age", self.wallet / "profile/profile.json"]
        saved = [path.read_bytes() for path in files]
        self.bundle.write_bytes(b"invalid signature")
        self.update(ok=False)
        self.assertEqual([path.read_bytes() for path in files], saved)
        self.assertEqual(snapshot(), before)
        self.package(self.tag, helper)
        self.update()
        self.assertEqual([path.read_bytes() for path in files], saved)
        self.assertEqual(snapshot(), before)
        self.assertEqual(files[0].read_bytes(), saved[0])
        self.assertEqual(json.loads(files[1].read_text())["version"], "0.0.2")

    def test_rejected_pair_keeps_old_cli(self):
        before = self.bin.read_bytes()
        for failure in ["mismatched helper", "tampered CLI", "missing helper", "interrupted helper download", "bad signature"]:
            with self.subTest(failure=failure):
                self.package("v0.0.1" if failure == "mismatched helper" else self.tag)
                if failure == "tampered CLI":
                    with (self.assets / self.name).open("ab") as stream:
                        stream.write(b"tampered")
                elif failure == "missing helper":
                    self.archive.unlink()
                    self.assertIsNone(self.update("--search")["available_helper"])
                elif failure == "interrupted helper download":
                    self.env["PARTIAL_ASSET"] = self.archive.name
                elif failure == "bad signature":
                    self.bundle.write_bytes(b"invalid")
                self.update(ok=False)
                self.assertEqual(self.bin.read_bytes(), before)
                self.assertFalse(self.bin.is_symlink())
                self.assertFalse(self.wallet.exists())
                self.assertEqual(self.update("--check")["installed_cli"], "v0.0.1")
                self.env.pop("PARTIAL_ASSET", None)
                shutil.copy2(os.environ["ZCASH_WALLET_TEST_NEXT"], self.assets / self.name)


if __name__ == "__main__":
    unittest.main()
