import { formatZec } from '@zcashlabs/zcash.js';
import type { HistoryEntry, PaymentState, ScanState, WalletBalance, WalletClient } from '@zcashlabs/zcash.js';
import { shieldPolicy } from './payments.js';

function zec(amount: bigint): string { return formatZec(amount) + ' ZEC'; }

function scanSummary(scan: ScanState): string {
  const height = scan.fullyScannedHeight;
  const complete = scan.scanComplete === true && height !== null &&
    (scan.tipHeight === null || height >= scan.tipHeight);
  const progress = height === null ? 'no fully scanned block yet' : 'fully scanned through block ' + height;
  const tip = scan.tipHeight !== null && !complete ? ' (known tip ' + scan.tipHeight + ')' : '';
  return (complete ? 'Scan complete' : 'Scan incomplete') + ' — ' + progress + tip;
}

export function balanceReport({ amounts, scan }: WalletBalance): string {
  const lines = [];
  if (amounts === null) {
    lines.push('Spendable balance unavailable. Run zcash-wallet-cli sync.');
  } else {
    // Ordinary send uses only Ironwood. Shielding uses owned transparent inputs separately.
    const pool = amounts.ironwood;
    lines.push('Spendable now (shielded): ' + zec(pool.spendable));
    lines.push('Change awaiting confirmations: ' + zec(pool.changePendingConfirmation));
    lines.push('Other shielded funds awaiting confirmations or scanning: ' + zec(pool.pendingSpendability));
    const transparent = amounts.transparent.regular.spendable + amounts.transparent.coinbase.spendable;
    const belowThreshold = transparent > 0n && transparent < shieldPolicy.shieldingThreshold;
    lines.push('Transparent funds ready for shielding (before fees): ' + zec(belowThreshold ? 0n : transparent));
    const pendingPublic = amounts.transparent.regular.pendingSpendability + amounts.transparent.coinbase.pendingSpendability;
    if (pendingPublic) lines.push('Transparent funds awaiting eligibility: ' + zec(pendingPublic));
    if (belowThreshold) lines.push(zec(transparent) + ' is below the shielding threshold of ' + zec(shieldPolicy.shieldingThreshold) + '.');
  }
  lines.push(scanSummary(scan));
  return lines.join('\n');
}

type Step = PaymentState['steps'][number];

function paymentStatus(entry?: HistoryEntry, step?: Step): string {
  // Scanned history includes incoming payments and survives seed-only recovery.
  const seen = step?.observation;
  if (entry?.minedHeight != null) {
    if (seen?.state === 'offMainChain') return 'Chain status changed; sync to confirm';
    return 'Mined at block ' + entry.minedHeight;
  }
  if (seen?.state === 'offMainChain') return 'Removed from the main chain';
  if (entry?.expiredAtMaxScannedHeight || step?.expiry.confirmedUnminedAt != null) return 'Expired unmined';
  if (seen?.state === 'mined' && seen.inclusion) return 'Mined at block ' + seen.inclusion.height;
  if (seen?.state === 'mempool') return 'In mempool, awaiting mining';
  const last = step?.attempts.at(-1);
  if (last?.outcome === 'acknowledged') return 'Submitted, awaiting mining';
  if (last?.outcome === 'rejected') return 'Submission rejected';
  if (last) return 'Submission unconfirmed';
  return step ? 'Prepared, no recorded submission' : 'Unmined';
}

// A transaction can contain another recipient's outputs. Classify only the funds
// received by this account, once their values account for the entire receipt.
async function receivedFunds(wallet: Pick<WalletClient, 'getTransaction'>, entry: HistoryEntry): Promise<string> {
  const tx = await wallet.getTransaction({txid: entry.txid});
  let shielded = 0n;
  let transparent = 0n;
  for (const output of tx?.outputs ?? []) {
    if (!output.receivingAccountIds.includes(entry.accountId)) continue;
    if (output.value === null) return 'fund type unavailable';
    switch (output.pool) {
      case 'transparent': transparent += output.value; break;
      case 'sapling':
      case 'ironwood':
      case 'legacyOrchard': shielded += output.value; break;
      default: return 'fund type unavailable';
    }
  }
  if (shielded + transparent !== entry.totalReceived || entry.totalReceived === 0n) return 'fund type unavailable';
  if (shielded && transparent) return 'shielded and transparent';
  return shielded ? 'shielded' : 'transparent';
}

async function transfer(wallet: Pick<WalletClient, 'getTransaction'>, entry?: HistoryEntry): Promise<string> {
  if (!entry) return 'Outgoing · amount unavailable';
  const { balanceDelta: net, totalSpent, totalReceived, fee } = entry;
  if (entry.isShielding) return 'Shielding ' + zec(totalReceived);
  if (!totalSpent) return 'Received ' + zec(totalReceived) + ' · ' + await receivedFunds(wallet, entry);
  if (fee === null) return (net < 0n ? 'Outgoing' : 'Wallet transfer') + ' · net balance change ' + zec(net);
  const transferred = net + fee;
  if (transferred < 0n) return 'Sent ' + zec(-transferred);
  if (transferred > 0n) return 'Received ' + zec(transferred);
  return 'Internal transfer · net transfer ' + zec(0n);
}

export async function historyReport(wallet: Pick<WalletClient, 'getTransaction'>, entries: readonly HistoryEntry[],
                                    operations: readonly PaymentState[], scan: ScanState): Promise<string> {
  const records = new Map<string, { entry?: HistoryEntry; step?: Step }>();
  for (const entry of entries) records.set(entry.txid, { entry });
  for (const operation of operations) {
    for (const step of operation.steps) {
      if (step.txid) records.set(step.txid, { ...records.get(step.txid), step });
    }
  }
  const lines = [];
  for (const [txid, { entry, step }] of records) {
    const fee = entry && entry.totalSpent > 0n && entry.fee !== null ? ' · Fee ' + zec(entry.fee) : '';
    const summary = await transfer(wallet, entry);
    lines.push(summary + ' · ' + paymentStatus(entry, step) + fee, '  ' + txid);
  }
  if (!lines.length) lines.push('No transactions recorded.');
  lines.push(scanSummary(scan));
  return lines.join('\n');
}
