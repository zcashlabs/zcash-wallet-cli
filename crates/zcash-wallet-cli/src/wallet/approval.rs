use anyhow::{ensure, Context, Result};
use serde::Deserialize;
use serde_json::Value;
use std::fmt::Write as _;

#[derive(Deserialize)]
struct SendReview<'a> {
    #[serde(rename = "operationId")]
    operation: &'a str,
    #[serde(rename = "totalFeeZEC")]
    fee: &'a str,
    #[serde(borrow)]
    steps: Vec<Step<'a>>,
}

#[derive(Deserialize)]
struct Step<'a> {
    #[serde(borrow)]
    outputs: Vec<Output<'a>>,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
enum Output<'a> {
    Payment {
        recipient: &'a str,
        #[serde(rename = "receiverPool")]
        pool: Pool,
        #[serde(rename = "amountZEC")]
        amount: &'a str,
        memo: Option<Memo<'a>>,
    },
    Change,
    StepFunding,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Pool {
    Transparent,
    Sapling,
    Ironwood,
}

#[derive(Deserialize)]
#[serde(untagged, deny_unknown_fields)]
enum Memo<'a> {
    Text { text: &'a str },
    Binary { hex: &'a str },
}

const ZATOSHIS_PER_ZEC: u64 = 100_000_000;

// The helper sends exact decimal strings. Never round a review amount through a float.
fn zatoshis(zec: &str) -> Result<u64> {
    let (whole, fraction) = match zec.split_once('.') {
        Some((whole, fraction)) if !fraction.is_empty() => (whole, fraction),
        None => (zec, ""),
        _ => anyhow::bail!("Invalid ZEC amount in the payment proposal"),
    };
    ensure!(
        !whole.is_empty()
            && fraction.len() <= 8
            && whole
                .bytes()
                .chain(fraction.bytes())
                .all(|b| b.is_ascii_digit()),
        "Invalid ZEC amount in the payment proposal"
    );
    let fraction = format!("{fraction:0<8}").parse::<u64>()?;
    whole
        .parse::<u64>()?
        .checked_mul(ZATOSHIS_PER_ZEC)
        .and_then(|value| value.checked_add(fraction))
        .context("Amount exceeds the supported payment range")
}

fn format_zec(value: u64) -> String {
    let fixed = format!(
        "{}.{:08}",
        value / ZATOSHIS_PER_ZEC,
        value % ZATOSHIS_PER_ZEC
    );
    fixed.trim_end_matches('0').trim_end_matches('.').to_owned()
}

pub(super) fn render(review: &Value) -> Result<String> {
    if review["action"] != "send" {
        // Keep the full shielding and journal recovery review, including transaction identities.
        let json = serde_json::to_string_pretty(review)?;
        let mut safe = String::new();
        for ch in json.chars() {
            if ch.is_ascii() && ch != '\x7f' {
                safe.push(ch);
            } else {
                safe.extend(ch.escape_unicode());
            }
        }
        return Ok(safe);
    }
    let proposal = SendReview::deserialize(review).context("Cannot read the payment proposal")?;
    let mut display = String::from("Review payment\n");
    let fee = zatoshis(proposal.fee)?;
    let mut total = fee;
    let mut has_shielded = false;
    let mut has_public = false;
    for output in proposal.steps.into_iter().flat_map(|step| step.outputs) {
        let Output::Payment {
            recipient,
            pool,
            amount,
            memo,
        } = output
        else {
            continue;
        };
        ensure!(
            !recipient.is_empty() && recipient.bytes().all(|byte| byte.is_ascii_alphanumeric()),
            "Missing or invalid address in payment proposal"
        );
        let privacy = match pool {
            Pool::Transparent => {
                has_public = true;
                "public"
            }
            Pool::Sapling | Pool::Ironwood => {
                has_shielded = true;
                "shielded"
            }
        };
        total = total
            .checked_add(zatoshis(amount)?)
            .context("Payment total overflow")?;
        writeln!(display, "Recipient ({privacy}): {}", recipient)?;
        writeln!(display, "Amount: {amount} ZEC")?;
        match memo {
            // Rust string quoting keeps text readable and prevents terminal or bidi controls
            // in a memo from disguising subsequent lines as payment instructions.
            Some(Memo::Text { text }) => writeln!(display, "Memo: {text:?}")?,
            Some(Memo::Binary { hex }) => {
                ensure!(
                    hex.len().is_multiple_of(2) && hex.bytes().all(|byte| byte.is_ascii_hexdigit()),
                    "Invalid binary memo in payment proposal"
                );
                writeln!(display, "Memo (hex): {hex}")?;
            }
            None => {}
        }
    }
    ensure!(
        has_shielded || has_public,
        "No recipient in the payment proposal"
    );
    writeln!(display, "Network fee: {} ZEC", proposal.fee)?;
    writeln!(display, "Total (amount + fee): {} ZEC", format_zec(total))?;
    if has_shielded {
        writeln!(
            display,
            "The shielded recipient address and amount are hidden on the blockchain."
        )?;
    }
    if has_public {
        writeln!(
            display,
            "The transparent recipient address and amount will be public on the blockchain."
        )?;
    }
    write!(
        display,
        "Operation ID: {}",
        proposal.operation.escape_debug()
    )?;
    Ok(display)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn uses_exact_amounts_and_excludes_change_and_intermediate_funding() {
        let review = json!({"action":"send","operationId":"op1","totalFeeZEC":"0.00000001","steps":[
            {"outputs":[{"kind":"step-funding","amountZEC":"20"}]},
            {"outputs":[{"kind":"payment","receiverPool":"sapling","recipient":"zs1","amountZEC":"0.99999999",
                        "memo":{"text":"café\nFee: 0\u{1b}[2J\u{202e}"}},
                        {"kind":"change","amountZEC":"19"}]}]});
        let screen = render(&review).expect("valid send proposal");
        assert!(screen.contains("Recipient (shielded): zs1\nAmount: 0.99999999 ZEC\n"));
        assert!(screen.contains("café"));
        assert!(screen
            .contains("The shielded recipient address and amount are hidden on the blockchain."));
        assert!(!screen.contains("will be public"));
        assert!(
            !screen.contains('\u{202e}')
                && !screen.contains('\x1b')
                && !screen.contains("\nFee: 0")
        );
        assert!(screen.contains("Network fee: 0.00000001 ZEC\nTotal (amount + fee): 1 ZEC"));
    }

    #[test]
    fn uses_each_selected_receiver_and_shows_binary_memos() {
        let review = json!({"action":"send","operationId":"op2","totalFeeZEC":"0.0001","steps":[{"outputs":[
            {"kind":"payment","receiverPool":"transparent","recipient":"ua1","amountZEC":"3"},
            {"kind":"payment","receiverPool":"ironwood","recipient":"ua2","amountZEC":"0.01","memo":{"hex":"ff00"}}]}]});
        let screen = render(&review).expect("valid send proposal");
        assert!(screen.contains("Recipient (public): ua1"));
        assert!(screen.contains("Recipient (shielded): ua2"));
        assert!(screen.contains("Memo (hex): ff00"));
        assert!(screen.contains("Total (amount + fee): 3.0101 ZEC"));
        assert!(screen.contains("address and amount will be public"));
    }

    #[test]
    fn malformed_binary_memo_cannot_reach_approval() {
        let review = json!({"action":"send","operationId":"op","totalFeeZEC":"0.0001","steps":[
            {"outputs":[{"kind":"payment","recipient":"ua2","receiverPool":"ironwood","amountZEC":"1",
                         "memo":{"hex":"00\nNetwork fee: 0"}}]}]});
        assert!(render(&review).is_err());
    }

    #[test]
    fn incomplete_or_unrecognized_proposals_cannot_reach_approval() {
        let mut review =
            json!({"action":"send","operationId":"op3","totalFeeZEC":"0","steps":[{"outputs":[]}]});
        assert!(render(&review).is_err());
        for (kind, pool, amount) in [
            ("payment", "unknown", "1"),
            ("unexpected", "transparent", "1"),
            ("payment", "ironwood", "1e3"),
            ("payment", "sapling", "0.000000001"),
            ("payment", "sapling", "184467440737.09551616"),
        ] {
            review["steps"][0]["outputs"] =
                json!([{"kind":kind,"receiverPool":pool,"recipient":"ua","amountZEC":amount}]);
            assert!(render(&review).is_err());
        }
    }
}
