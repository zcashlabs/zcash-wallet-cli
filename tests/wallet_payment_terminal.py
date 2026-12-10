"""Drive one Regtest CLI command on a controlling TTY for wallet_payments_regtest.mjs."""
import json
import os
from pathlib import Path
import sys

from wallet_cli_linux import WalletCLI, confirm_disposable_backup

request = json.load(sys.stdin)
case = WalletCLI()
case.presentation = request.get("presentation", "json")
case.root = Path(os.environ["ZCASH_WALLET_TEST_PROFILES"])
case.binary = Path(os.environ["ZCASH_WALLET_TEST_BINARY"]).resolve()
password = request.get("password", "disposable regtest password")
answers = [("Wallet encryption passphrase: ", password)]
reviews = []
args = request["args"]
if args[0] in ("init", "restore", "watch"):
    answers.append(("Confirm wallet encryption passphrase: ", password))
    if args[0] == "init":
        answers.append(("confirm your backup: ", confirm_disposable_backup))
    elif args[0] == "watch":
        answers.append(("Unified full viewing key: ", request["viewingKey"]))
    elif "--backup" in args:
        answers.append(("Original backup passphrase: ", request.get("backupPassword", "disposable regtest password")))
    else:
        answers.append(("English recovery phrase: ", "abandon " * 23 + "art"))
if "--memo" in args:
    answers.append(("Private memo: ", request["memo"]))
if "decision" in request:
    def review(screen):
        text = screen.decode().replace("\r\n", "\n")
        if args[0] == "send":
            start = text.index("Review payment\n")
            end = text.index("\nType approve to authorize", start)
            reviews.append(text[start:end])
        else:
            start = text.index("{")
            reviews.append(json.JSONDecoder().raw_decode(text[start:])[0])
        return request["decision"]
    answers.append(("press Enter to cancel: ", review))
value = case.run_wallet(request.get("profile", "payer"), args, answers, success=request.get("success", True),
                        interrupt_review=request.get("crash", False), interrupt_above=request.get("interruptAbove"))
print(json.dumps({"value": value, "reviews": reviews}))
