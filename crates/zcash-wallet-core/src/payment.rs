use crate::bridge::{exchange, Answer, Request};
use crate::{read_backup, Wallet};
use anyhow::{ensure, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// The existing journal entry that prevented a new payment from starting.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockedPayment {
    operation_id: String,
    status: RecordedStatus,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
enum RecordedStatus {
    AwaitingApproval,
    Building,
    Prepared,
    Submitted,
    InMempool,
    SubmissionUncertain,
    Rejected,
    Expired,
    OffMainChain,
    MultipleSteps,
    NeedsAttention,
}

impl BlockedPayment {
    pub(crate) const CODE: &'static str = "UNRESOLVED_OPERATION_USE_RESUME";

    pub(super) fn from_event(value: &Value) -> Option<Self> {
        let blocked: Self = serde_json::from_value(value.clone()).ok()?;
        // Only a journal ID from the pinned SDK may become a CLI argument.
        (blocked.operation_id.len() == 64
            && blocked.operation_id.bytes().all(|b| b.is_ascii_hexdigit()))
        .then_some(blocked)
    }

    /// ID accepted by the read-only resume command.
    pub fn operation_id(&self) -> &str {
        &self.operation_id
    }

    /// Plain-language summary of the last recorded observation.
    pub fn last_known_state(&self) -> &'static str {
        match self.status {
            RecordedStatus::AwaitingApproval => "Awaiting approval",
            RecordedStatus::Building => "Building the transaction",
            RecordedStatus::Prepared => "Prepared, with no recorded submission",
            RecordedStatus::Submitted => "Submission acknowledged, awaiting mining",
            RecordedStatus::InMempool => "Seen in the mempool, awaiting mining",
            RecordedStatus::SubmissionUncertain => "Submission outcome unknown",
            RecordedStatus::Rejected => "Last submission attempt rejected",
            RecordedStatus::Expired => "Expired without being mined",
            RecordedStatus::OffMainChain => "Removed from the main chain",
            RecordedStatus::MultipleSteps => "Multiple transaction steps are unresolved",
            RecordedStatus::NeedsAttention => "Needs inspection",
        }
    }
}

impl std::fmt::Display for BlockedPayment {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Wallet helper reported {}", Self::CODE)
    }
}

impl std::error::Error for BlockedPayment {}

/// Operation to perform with the original payment journal entry.
#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Recovery {
    /// Read stored and observed transaction state without submitting.
    Inspect,
    /// Submit the exact retained transaction bytes after observation and approval.
    Retry,
    /// Release the input locks of an unbuilt proposal after approval.
    Abandon,
}

/// A wallet payment intent or recovery request. Monetary values are decimal strings in ZEC.
#[derive(Serialize)]
#[serde(
    tag = "kind",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
pub enum Payment<'a> {
    /// Send to one address or one supported ZIP 321 payment URI.
    Send {
        /// Zcash address or URI.
        recipient: &'a str,
        /// Decimal amount for a plain address.
        #[serde(skip_serializing_if = "Option::is_none")]
        amount: Option<&'a str>,
        /// Optional private memo entered at the terminal.
        #[serde(skip_serializing_if = "Option::is_none")]
        memo: Option<&'a str>,
        /// Stable application request identifier.
        #[serde(skip_serializing_if = "Option::is_none")]
        request_id: Option<&'a str>,
    },
    /// Move the wallet's eligible owned transparent funds to its shielded pool.
    Shield {
        /// Stable application request identifier.
        #[serde(skip_serializing_if = "Option::is_none")]
        request_id: Option<&'a str>,
    },
    /// Inspect an operation, or explicitly recover retained work.
    Resume {
        /// Operation ID or transaction ID. Omit to list operations recorded in this wallet.
        #[serde(skip_serializing_if = "Option::is_none")]
        operation_id: Option<&'a str>,
        /// Requested action on the journal entry.
        mode: Recovery,
    },
}
impl std::fmt::Debug for Payment<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Send { .. } => "Send(redacted)",
            Self::Shield { .. } => "Shield",
            Self::Resume { .. } => "Resume",
        })
    }
}

#[derive(Serialize)]
struct PaymentRequest<'a> {
    #[serde(flatten)]
    request: Request<'a>,
    payment: Payment<'a>,
}

impl Wallet {
    /// Review and execute one payment action while holding the exclusive wallet lock.
    /// The callback sees the SDK proposal or previously recorded exact transaction identities.
    ///
    /// # Errors
    /// Returns unlock, signing, network or journal errors. An unknown submission can be
    /// inspected with `wallet resume` without constructing another payment.
    pub fn payment(
        &self,
        payment: Payment<'_>,
        password: &str,
        approve: &mut dyn FnMut(&Value) -> Result<bool>,
    ) -> Result<Value> {
        let backup = self.root.join("profile/recovery.age");
        let expected = match &payment {
            Payment::Send { .. } => Some("send"),
            Payment::Shield { .. } => Some("shield"),
            Payment::Resume {
                mode: Recovery::Abandon,
                ..
            } => Some("abandon"),
            Payment::Resume {
                mode: Recovery::Retry,
                ..
            } => Some("retry"),
            Payment::Resume {
                mode: Recovery::Inspect,
                ..
            } => None,
        };
        let requires_signer = matches!(payment, Payment::Send { .. } | Payment::Shield { .. });
        ensure!(
            !requires_signer || backup.is_file(),
            "Spending requires a phrase-backed wallet; this profile has no signing backup"
        );
        let unlocked = self.unlock(password, crate::Access::Online, &mut |_| {})?;
        let request = PaymentRequest {
            request: unlocked.request("payment"),
            payment,
        };
        let mut review_payment = |review: &Value| {
            ensure!(
                expected.is_some() && review["action"].as_str() == expected,
                "Unexpected wallet approval request"
            );
            let approved = approve(review)?;
            let secret = if approved && requires_signer {
                Some(read_backup(&backup, password)?)
            } else {
                None
            };
            Ok(Answer { approved, secret })
        };
        exchange(
            &unlocked.bundle,
            &request,
            &mut |_| {},
            Some(&mut review_payment),
        )
        .context("Wallet payment operation failed. Inspect the journal with 'zcash-wallet-cli resume' before starting another payment")
    }
}

#[cfg(test)]
mod tests {
    use super::BlockedPayment;
    use serde_json::json;

    #[test]
    fn blocked_error_requires_a_journal_id_and_known_state() {
        let id = "a1".repeat(32);
        let event = json!({"operationId": id, "status": "submitted"});
        assert_eq!(
            BlockedPayment::from_event(&event).unwrap().operation_id(),
            id
        );
        for invalid in [
            json!({"operationId":"", "status":"submitted"}),
            json!({"operationId":";".repeat(64),"status":"submitted"}),
            json!({"operationId":id,"status":"unknown future wire value"}),
        ] {
            assert!(BlockedPayment::from_event(&invalid).is_none());
        }
    }
}
