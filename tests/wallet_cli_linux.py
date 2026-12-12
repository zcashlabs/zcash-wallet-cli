"""Drive the native CLI's controlling TTY with a disposable published phrase."""

import errno
import json
import os
from pathlib import Path
import pty
import re
import select
import signal
import subprocess
import tempfile
import time
import unittest


def backup_answers(saved=None):
    words = []
    positions = set()

    def answer(screen):
        if not words:
            numbered = re.findall(rb"(\d+)\. ([a-z]+) ", screen)
            if [int(position) for position, _ in numbered] != list(range(1, 25)):
                raise AssertionError("Missing numbered 24-word backup")
            words.extend(word.decode() for _, word in numbered)
            if saved is not None:
                saved.append(" ".join(words))
        position = int(re.search(rb"Word #(\d+) from your backup:", screen).group(1))
        if not 1 <= position <= 24 or position in positions:
            raise AssertionError("Expected three distinct backup word positions")
        positions.add(position)
        return words[position - 1]

    return [("from your backup: ", answer)] * 3


class WalletCLI(unittest.TestCase):
    presentation = "json"

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.binary = Path(os.environ.get("ZCASH_WALLET_TEST_BINARY", "target/debug/zcash-wallet-cli")).resolve()

    def run_wallet(self, name, args, answers, *, success=True, interrupt_review=False, interrupt_above=None, interrupt_at=None):
        # A full operation journal can exceed a pipe's buffer before the child exits.
        output = tempfile.TemporaryFile(mode="w+")
        pid, terminal = pty.fork()
        if not pid:
            if self.presentation != "terminal":
                os.dup2(output.fileno(), 1)
            profile_args = ["--wallet-dir", str(self.root / name)] if name is not None else []
            os.execv(self.binary, [str(self.binary), *(["--json"] if self.presentation == "json" else []),
                                   *profile_args, *args])
        buffer = b""
        sent_interrupt = False
        deadline = time.monotonic() + 100
        try:
            while time.monotonic() < deadline:
                if not select.select([terminal], [], [], 1)[0]:
                    continue
                try:
                    data = os.read(terminal, 4096)
                except OSError as err:
                    if err.errno == errno.EIO:
                        break
                    raise
                if not data:
                    break
                buffer += data
                if interrupt_at and not sent_interrupt and interrupt_at.encode() in buffer:
                    os.write(terminal, b"\x03")
                    sent_interrupt = True
                if interrupt_above is not None and not sent_interrupt:
                    for height, target in re.findall(rb"Scanned block (\d+) / (\d+) ", buffer):
                        if interrupt_above < int(height) < int(target):
                            os.write(terminal, b"\x03")  # Actual Ctrl+C to the foreground process group.
                            sent_interrupt = True
                            break
                if answers and answers[0][0].encode() in buffer:
                    _, answer = answers.pop(0)
                    if callable(answer):
                        answer = answer(buffer)
                        if interrupt_review:
                            os.killpg(pid, signal.SIGKILL)
                            break
                    os.write(terminal, (answer + "\n").encode())
                    buffer = b""
            else:
                os.kill(pid, 9)
                self.fail("Wallet command timed out")
        finally:
            os.close(terminal)
            _, status = os.waitpid(pid, 0)
            with output:
                output.seek(0)
                stdout = output.read()
        if answers:
            message = json.loads(stdout).get("error", "") if stdout else "no CLI output"
            self.fail("Wallet stopped before completing its prompts: " + message)
        if interrupt_review:
            self.assertEqual(os.waitstatus_to_exitcode(status), -signal.SIGKILL)
            return None
        if interrupt_above is not None or interrupt_at:
            self.assertTrue(sent_interrupt, "wallet did not reach the requested interrupt point")
            self.assertIn(os.waitstatus_to_exitcode(status), (-signal.SIGINT, 128 + signal.SIGINT))
            return buffer.decode().replace("\r\n", "\n")
        self.assertEqual(os.waitstatus_to_exitcode(status) == 0, success, stdout)
        if self.presentation == "redirected":
            return {"stdout": stdout, "progress": buffer.decode().replace("\r\n", "\n")}
        if self.presentation == "terminal":
            return buffer.decode().replace("\r\n", "\n")
        if self.presentation == "text":
            return stdout
        if success:
            return json.loads(stdout)
        result = json.loads(stdout)
        self.assertIn("error", result)
        return result

    def test_switch_saved_endpoint_preserves_existing_profile(self):
        first = "http://127.0.0.1:9067"
        second = "http://127.0.0.1:19068"
        self.run_wallet("existing", ["endpoint", first], [])
        root = self.root / "existing"
        self.assertEqual(json.loads((root / "endpoint.json").read_text()), first)
        profile = root / "profile"
        profile.mkdir()
        metadata = profile / "profile.json"
        record = dict(format=1, endpoint=first, salt="fixture", version="dev",
                      database="db-fixture", future_field="preserved")
        metadata.write_text(json.dumps(record))
        self.run_wallet("existing", ["endpoint", second], [], success=False)
        self.assertEqual(json.loads(metadata.read_text()), record)
        self.run_wallet("existing", ["endpoint", second, "--yes"], [])
        self.assertEqual(json.loads(metadata.read_text()), {**record, "endpoint": second})

    def test_no_command_in_scripts_leaves_profile_untouched(self):
        root = self.root / "unused"
        for flags in ([], ["--json"]):
            result = subprocess.run([self.binary, "--wallet-dir", root, *flags], stdin=subprocess.DEVNULL,
                                    capture_output=True, text=True, timeout=5)
            self.assertNotEqual(result.returncode, 0)
            message = json.loads(result.stdout)["error"] if flags else result.stderr
            self.assertIn("--help", message)
            self.assertFalse(root.exists())

    @unittest.skipUnless(os.environ.get("ZCASH_WALLET_GUIDED_REGTEST"), "disposable guided Regtest")
    def test_guided_first_run(self):
        endpoint = os.environ["ZCASH_WALLET_GUIDED_REGTEST"]
        self.presentation = "terminal"
        pwd = "Disposable guided test passphrase"
        unlock = [("Wallet encryption passphrase: ", pwd)]
        passwords = unlock + [("Confirm wallet encryption passphrase: ", pwd)]
        # A failed word can be retried. An empty reply cancels before the wallet exists.
        cancelled = self.run_wallet("cancelled", ["init", "--endpoint", endpoint], passwords + [
            ("from your backup: ", "incorrect"), ("from your backup: ", "")], success=False)
        self.assertIn("Backup check cancelled", cancelled)
        self.assertFalse((self.root / "cancelled/profile").exists())

        def node():
            login = os.environ.get("ZCASH_WALLET_GUIDED_SSH_LOGIN")
            if login:
                from urllib.parse import urlsplit
                return [("Choose a number: ", "2"), ("SSH login (user@server or config alias): ", login),
                        ("on that server [9067]: ", str(urlsplit(endpoint).port))]
            return [("Choose a number: ", "1"), ("[http://127.0.0.1:9067]: ", endpoint)]
        words = []

        # Fail a real probe, then choose the working node before revealing a backup.
        created = self.run_wallet("guided", [],
            [("Choose a number: ", "1"), ("Choose a number: ", "1"),
             ("[http://127.0.0.1:9067]: ", "http://127.0.0.1:1"), ("Choose a number: ", "2"),
             *node(), *passwords, *backup_answers(words)])
        self.assertRegex(created, "Sync complete at block|Reached the current sync target")
        address = created.split("Your shielded receiving address\n")[1].splitlines()[0]
        self.assertTrue(address.startswith("u"))
        record = self.root / "guided/profile/profile.json"
        before = record.read_bytes()
        reopened = self.run_wallet("guided", [], unlock.copy())
        self.assertIn(address, reopened)
        self.assertNotIn(pwd, reopened)
        self.assertRegex(reopened, "Spendable at last scan: 0 ZEC|Spendable balance is unavailable")
        self.assertRegex(reopened, "Scanned through block|first block")
        self.assertIn("Your node is at block", reopened)
        self.assertEqual(reopened.count("Next:"), 1)
        self.assertEqual(record.read_bytes(), before)

        # Reuse a saved route. Interrupt after the restored profile is durable.
        self.run_wallet("recovered", ["endpoint", json.loads(before)["endpoint"]], [])
        self.run_wallet("recovered", [],
            [("Choose a number: ", "2"), ("Roughly when did you create this wallet?", ""),
             *passwords, ("English recovery phrase: ", words[0])], interrupt_at="Scanning for payments.")
        record = self.root / "recovered/profile/profile.json"
        before = record.read_bytes()
        self.assertIn(address, self.run_wallet("recovered", [], unlock.copy()))
        self.assertIn("Sync complete", self.run_wallet("recovered", ["sync"], unlock.copy()))
        self.assertIn(address, self.run_wallet("recovered", ["receive"], unlock.copy()))
        self.assertEqual(record.read_bytes(), before)

        # A restored wallet has a scanned balance even if the saved node goes offline.
        self.run_wallet("recovered", ["endpoint", "http://127.0.0.1:1", "--yes"], [])
        offline = self.run_wallet("recovered", [], [("Choose a number: ", "4"), *unlock])
        self.assertIn("last saved scan", offline)
        self.assertIn("Spendable at last scan: 0 ZEC", offline)
        self.assertIn(address, offline)

    def test_viewing_key_cannot_sign(self):
        from wallet_helper_linux import PUBLIC_VIEWING_KEY

        password = "disposable view-only test passphrase"
        self.run_wallet("viewer", ["watch", "--full-scan"], [
            ("Wallet encryption passphrase: ", password), ("Confirm wallet encryption passphrase: ", password),
            ("Unified full viewing key: ", PUBLIC_VIEWING_KEY)])
        for args in (["shield", "--yes"], ["send", "unused", "1", "--yes"]):
            result = self.run_wallet("viewer", args, [("Wallet encryption passphrase: ", password)], success=False)
            self.assertIn("requires a phrase-backed wallet", result["error"])

    @unittest.skipUnless(os.environ.get("ZCASH_WALLET_TEST_NEXT"), "requires two versioned CLI builds")
    def test_upgrade_reopens_private_copy(self):
        self.binary = Path(os.environ["ZCASH_WALLET_TEST_PREVIOUS"])
        original_bundle = Path(os.environ["ZCASH_WALLET_TEST_BUNDLE"])
        wallet = self.root / "upgrade"
        wallet.mkdir(mode=0o700)
        root = wallet / "bundles"
        for version in ("0.0.1", "0.0.2"):
            bundle = root / version
            bundle.mkdir(parents=True)
            (bundle / "VERSION").write_text(f"v{version}\n")
            (bundle / "bin").symlink_to(original_bundle / "bin")
            (bundle / "dist").symlink_to(original_bundle / "dist")
        password = "Disposable wallet upgrade passphrase"
        self.run_wallet("upgrade", ["restore", "--full-scan"], [
            ("Wallet encryption passphrase: ", password), ("Confirm wallet encryption passphrase: ", password),
            ("English recovery phrase: ", "abandon " * 23 + "art")])
        meta = wallet / "profile/profile.json"
        old = json.loads(meta.read_text())
        self.assertEqual(old["version"], "0.0.1")
        self.binary = Path(os.environ["ZCASH_WALLET_TEST_NEXT"])
        def unlock(pwd):
            return [("Wallet encryption passphrase: ", pwd)]
        self.run_wallet("upgrade", ["balance"], unlock("incorrect"), success=False)
        self.assertEqual(json.loads(meta.read_text()), old)
        self.run_wallet("upgrade", ["balance"], unlock(password))
        new = json.loads(meta.read_text())
        self.assertEqual(new["version"], "0.0.2")
        self.assertNotEqual(old["database"], new["database"])
        self.assertTrue((meta.parent / old["database"]).is_dir())
        self.binary = Path(os.environ["ZCASH_WALLET_TEST_PREVIOUS"])
        self.run_wallet("upgrade", ["balance"], unlock(password), success=False)
        self.assertEqual(json.loads(meta.read_text()), new)

    @unittest.skipUnless(os.environ.get("ZCASH_WALLET_TEST_ENDPOINT"), "opt-in live node")
    def test_new_account_and_recovery(self):
        pwd = "Disposable testing passphrase"
        def create():
            return [("Wallet encryption passphrase: ", pwd), ("Confirm wallet encryption passphrase: ", pwd)]

        endpoint = ["--endpoint", os.environ["ZCASH_WALLET_TEST_ENDPOINT"]]
        original = self.run_wallet("new", ["init", *endpoint], create() + backup_answers())
        def read(name, *args):
            return self.run_wallet(name, args, [("Wallet encryption passphrase: ", pwd)])
        read("new", "sync")
        address = read("new", "address")
        self.assertTrue(address["address"].startswith("u"))
        self.assertEqual(read("new", "address"), address)
        backup = self.root / "new/profile/recovery.age"
        self.run_wallet("copy", ["restore", *endpoint, "--birthday", str(original["birthday"]), "--backup", str(backup)],
                        create() + [("Original backup passphrase: ", pwd)])
        read("copy", "sync")
        self.assertEqual(read("copy", "address"), address)

    def test_recovery_date_options(self):
        offline = ["--endpoint", "http://127.0.0.1:1"]
        for command in ("restore", "watch"):
            for date, message in (("2024-02-30", "valid date"), ("9999-12-31", "future")):
                error = self.run_wallet("unused", [command, *offline, "--date", date], [], success=False)
                self.assertIn(message, error["error"])
                self.assertIn("--full-scan", error["error"])
            error = self.run_wallet("unused", [command, *offline, "--date", "2020-01-01"], [], success=False)
            self.assertIn("endpoint", error["error"])
            self.assertIn("--full-scan", error["error"])
        self.presentation = "text"
        password = "Disposable date prompt passphrase"
        self.run_wallet("unknown-date", ["restore", *offline], [
            ("Roughly when did you create this wallet?", ""), ("Wallet encryption passphrase: ", password),
            ("Confirm wallet encryption passphrase: ", password), ("English recovery phrase: ", "abandon " * 23 + "art")])
        self.assertTrue((self.root / "unknown-date/profile/profile.json").is_file())

    def test_encrypted_backup_restore_and_reopen(self):
        pwd = "Disposable testing passphrase"
        phrase = "abandon " * 23 + "art"
        def create():
            return [("Wallet encryption passphrase: ", pwd), ("Confirm wallet encryption passphrase: ", pwd)]
        offline = ["--full-scan", "--endpoint", "http://127.0.0.1:1"]
        original = self.run_wallet("original", ["restore", *offline], create() + [("English recovery phrase: ", phrase)])
        profile = self.root / "original/profile"
        self.assertEqual((profile / "recovery.age").stat().st_mode & 0o777, 0o600)
        self.assertNotIn(phrase.encode(), (profile / "recovery.age").read_bytes())
        self.assertFalse(original["viewOnly"])
        self.run_wallet("original", ["balance"], [("Wallet encryption passphrase: ", "incorrect")], success=False)
        balance = self.run_wallet("original", ["balance"], [("Wallet encryption passphrase: ", pwd)])
        self.assertEqual(balance["accountId"], original["id"])
        self.run_wallet("original", ["restore", *offline], [], success=False)
        restore = ["restore", *offline, "--backup", str(profile / "recovery.age")]
        for original_password in ("", "incorrect"):
            error = self.run_wallet("restored", restore, create() + [("Original backup passphrase: ", original_password)],
                                    success=False)
            self.assertIn("original backup passphrase", error["error"].lower())
            self.assertFalse((self.root / "restored/profile").exists())
        other = self.run_wallet("restored", restore, create() + [("Original backup passphrase: ", pwd)])
        self.assertEqual(other["birthday"], original["birthday"])
        self.assertFalse(other["viewOnly"])


if __name__ == "__main__":
    unittest.main()
