// Presentation cases that a live chain cannot produce deterministically (partial scans and lost submissions).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const bundle = process.env.ZCASH_WALLET_TEST_BUNDLE;
const { balanceReport, historyReport } = await import(pathToFileURL(join(bundle, 'dist/reports.js')));
const scan = {fullyScannedHeight: 91, maxScannedHeight: 99, tipHeight: 100, scanComplete: false};
const zero = {spendable: 0n, pendingSpendability: 0n, changePendingConfirmation: 0n};

test('partial balance describes the last fully scanned block and counts only sendable funds', () => {
  const amounts = {
    ironwood: {...zero, spendable: 1n, changePendingConfirmation: 4200n, pendingSpendability: 11n},
    transparent: {regular: {...zero, spendable: 9000n}, coinbase: {...zero, pendingSpendability: 2n}},
  };
  const text = balanceReport({amounts, scan});
  assert.ok(text.startsWith('Spendable now: 0.00000001 ZEC\n'));
  assert.ok(text.includes('Change awaiting confirmations: 0.000042 ZEC'));
  assert.ok(text.includes('0.00009 ZEC is below the shielding threshold'));
  assert.ok(text.includes('Scan incomplete — fully scanned through block 91 (known tip 100)'));
});

test('receipts distinguish failed or unknown submission, mining, and chain removal', () => {
  const txid = 'a'.repeat(64);
  const history = (attempts, observation) => historyReport([], [{steps: [{
    txid, attempts, observation, expiry: {confirmedUnminedAt: null},
  }]}], scan);
  assert.match(history([{outcome: 'unknown'}], null), /Submission unconfirmed/);
  assert.match(history([{outcome: 'rejected'}], null), /Submission rejected/);
  assert.match(history([{outcome: 'acknowledged'}], null), /Submitted, awaiting mining/);
  assert.match(history([], {state: 'mined', inclusion: {height: 90}}), /Mined at block 90/);
  assert.match(history([], {state: 'offMainChain'}), /Removed from the main chain/);
});
